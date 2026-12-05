/**
 * npm-original — find the likely original package among same/near-name npm results.
 * Browser script (also loadable from Node for self-tests via vm/fs).
 */
(function (root) {
  "use strict";

  var NPM_SEARCH = "https://registry.npmjs.org/-/v1/search";
  var NPM_REG = "https://registry.npmjs.org/";
  var GH_API = "https://api.github.com/repos/";
  var GH_CACHE_KEY = "npm-original:gh:v1:";
  var GH_TOKEN = null;
  var MAX_GH = 8;

  /** Optional: server-side callers pass a token to raise GitHub's anonymous rate limit. */
  function setGithubToken(token) {
    GH_TOKEN = token || null;
  }
  var SEARCH_SIZE = 25;

  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }

  function normalizeQuery(q) {
    return String(q || "")
      .trim()
      .replace(/^npm\s+install\s+/i, "")
      .replace(/^npm\s+i\s+/i, "");
  }

  /** Generate search variants — npm search alone misses spaced / stripped forms. */
  function generateVariants(name) {
    var n = normalizeQuery(name);
    if (!n) return [];
    var unscoped = n.includes("/") ? n.split("/").pop() : n;
    var base = unscoped.toLowerCase();
    var set = {};
    function add(s) {
      // Avoid ultra-short tokens (e.g. stripping -rs from tsc-rs → "tsc") — they flood unrelated hits.
      if (s && s.length >= 4) set[s] = true;
    }
    add(n);
    add(base);
    add(base.replace(/-/g, " "));
    add(base.replace(/_/g, " "));
    add(base.replace(/[-_.]/g, ""));
    add(base.replace(/-/g, ""));
    // Optional suffix strip only if remainder stays long enough
    function addStrip(re) {
      if (re.test(base)) {
        var rest = base.replace(re, "");
        if (rest.length >= 4) add(rest);
      }
    }
    addStrip(/-rs$/i);
    addStrip(/-rust$/i);
    addStrip(/\.js$/i);
    return Object.keys(set);
  }

  function parseGithubRepo(repoUrl) {
    if (!repoUrl || typeof repoUrl !== "string") return null;
    var s = repoUrl.trim();
    // git+https://github.com/owner/repo.git | https://github.com/owner/repo | github:owner/repo
    var m = s.match(/github\.com[/:]([^/]+)\/([^/#?\s]+)/i);
    if (!m) {
      m = s.match(/^github:([^/]+)\/([^/#?\s]+)/i);
    }
    if (!m) return null;
    var owner = m[1];
    var repo = m[2].replace(/\.git$/i, "");
    if (!owner || !repo) return null;
    return { owner: owner, repo: repo, full: owner + "/" + repo };
  }

  function namesSimilar(a, b) {
    function parts(name) {
      var raw = String(name || "").toLowerCase();
      var scope = null;
      var local = raw;
      if (raw.indexOf("/") >= 0) {
        var bits = raw.split("/");
        scope = bits[0].replace(/^@/, "");
        local = bits.slice(1).join("/");
      }
      return {
        scope: scope,
        local: local,
        compact: local.replace(/[-_.]/g, ""),
        scopeCompact: scope ? scope.replace(/[-_.]/g, "") : null,
      };
    }
    var A = parts(a);
    var B = parts(b);
    if (!A.compact || !B.compact) return false;
    if (A.compact === B.compact) return true;
    // @tsc-rs/linux-x64 vs tsc-rs — scope matches the other package's local name
    if (A.scopeCompact && A.scopeCompact === B.compact) return true;
    if (B.scopeCompact && B.scopeCompact === A.compact) return true;
    // @chatium/tsc-rs-darwin-arm64 vs tsc-rs — local contains core
    if (A.compact.indexOf(B.compact) >= 0 || B.compact.indexOf(A.compact) >= 0) {
      // require the shorter core to be at least 4 chars to avoid "rs" noise
      var shorter = A.compact.length <= B.compact.length ? A.compact : B.compact;
      if (shorter.length >= 4) return true;
    }
    // loose shared prefix on local compact forms
    var n = Math.min(A.compact.length, B.compact.length);
    if (n < 4) return false;
    var k = 0;
    while (k < n && A.compact[k] === B.compact[k]) k++;
    return k >= Math.min(6, n - 1);
  }

  function orderOfMagnitudeGap(hi, lo) {
    if (!hi || hi <= 0) return false;
    if (!lo || lo <= 0) return hi >= 100;
    return hi / lo >= 10;
  }

  async function fetchJson(url, opts) {
    opts = opts || {};
    var res = await fetch(url, {
      headers: opts.headers || {},
    });
    if (res.status === 429) {
      var err = new Error("rate_limited");
      err.status = 429;
      err.url = url;
      throw err;
    }
    if (!res.ok) {
      var err2 = new Error("http_" + res.status);
      err2.status = res.status;
      throw err2;
    }
    return res.json();
  }

  async function searchNpm(text) {
    var url =
      NPM_SEARCH +
      "?text=" +
      encodeURIComponent(text) +
      "&size=" +
      SEARCH_SIZE;
    var data = await fetchJson(url);
    return (data.objects || []).map(function (o) {
      var p = o.package || {};
      var dl = o.downloads || {};
      return {
        name: p.name,
        description: p.description || "",
        version: p.version || "",
        publisher: (p.publisher && p.publisher.username) || "",
        maintainers: (p.maintainers || []).map(function (m) {
          return m.username;
        }),
        weeklyDownloads: typeof dl.weekly === "number" ? dl.weekly : null,
        monthlyDownloads: typeof dl.monthly === "number" ? dl.monthly : null,
        repositoryUrl: (p.links && p.links.repository) || p.repository || "",
        npmUrl: (p.links && p.links.npm) || "https://www.npmjs.com/package/" + p.name,
        keywords: p.keywords || [],
        date: p.date || null,
      };
    });
  }

  async function fetchCreated(name) {
    var enc = name
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    try {
      var data = await fetchJson(NPM_REG + enc);
      return (data.time && data.time.created) || null;
    } catch (e) {
      return null;
    }
  }

  function ghCacheGet(full) {
    try {
      if (typeof sessionStorage === "undefined") return null;
      var raw = sessionStorage.getItem(GH_CACHE_KEY + full);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function ghCacheSet(full, val) {
    try {
      if (typeof sessionStorage === "undefined") return;
      sessionStorage.setItem(GH_CACHE_KEY + full, JSON.stringify(val));
    } catch (e) {}
  }

  async function fetchGithub(owner, repo) {
    var full = owner + "/" + repo;
    var cached = ghCacheGet(full);
    if (cached) return cached;
    try {
      var ghHeaders = { Accept: "application/vnd.github+json" };
      if (GH_TOKEN) ghHeaders.Authorization = "Bearer " + GH_TOKEN;
      var data = await fetchJson(GH_API + owner + "/" + repo, {
        headers: ghHeaders,
      });
      var info = {
        full: full,
        fork: !!data.fork,
        parent: data.parent && data.parent.full_name ? data.parent.full_name : null,
        stars: data.stargazers_count || 0,
        description: data.description || "",
        ok: true,
      };
      ghCacheSet(full, info);
      return info;
    } catch (e) {
      if (e && e.status === 429) throw e;
      var miss = { full: full, fork: false, parent: null, stars: 0, ok: false, error: String(e.message || e) };
      ghCacheSet(full, miss);
      return miss;
    }
  }

  /**
   * Classify candidates.
   * Order: GitHub fork parent > download magnitude > repo ownership > publish time (weak).
   * Never treat earliest publish alone as original.
   */
  function classify(packages, query) {
    var q = normalizeQuery(query);
    var byRepo = {};
    packages.forEach(function (p) {
      if (!p.github || !p.github.full) return;
      var key = p.github.full.toLowerCase();
      if (!byRepo[key]) byRepo[key] = [];
      byRepo[key].push(p);
    });

    function bestOnRepo(full) {
      var list = byRepo[(full || "").toLowerCase()] || [];
      if (!list.length) return null;
      return list.slice().sort(function (a, b) {
        return (b.weeklyDownloads || 0) - (a.weeklyDownloads || 0);
      })[0];
    }

    // Pass 1: fork / same-repo tags
    packages.forEach(function (p) {
      p.classification = "uncertain";
      p.reason = "Not enough signal yet.";
      p.relatedTo = null;

      var gh = p.github;
      if (gh && gh.ok && gh.fork && gh.parent) {
        var parentPkg = bestOnRepo(gh.parent);
        if (parentPkg && parentPkg.name !== p.name) {
          p.classification = "fork";
          p.relatedTo = parentPkg.name;
          p.reason =
            "GitHub repo is a fork of " +
            gh.parent +
            " (maps to " +
            parentPkg.name +
            ").";
          return;
        }
        // fork but parent not in candidate set
        p.classification = "fork";
        p.relatedTo = gh.parent;
        p.reason = "GitHub repo is a fork of " + gh.parent + " (parent package not in results).";
        return;
      }
    });

    // Identify dominant repo = highest total weekly downloads among non-fork packages' repos
    var repoScore = {};
    packages.forEach(function (p) {
      if (p.classification === "fork") return;
      if (!p.github || !p.github.full) return;
      var k = p.github.full.toLowerCase();
      repoScore[k] = (repoScore[k] || 0) + (p.weeklyDownloads || 0);
    });
    var dominantRepo = null;
    var dominantScore = -1;
    Object.keys(repoScore).forEach(function (k) {
      if (repoScore[k] > dominantScore) {
        dominantScore = repoScore[k];
        dominantRepo = k;
      }
    });

    // Pass 2: same-project companions on dominant (or any shared) repo
    packages.forEach(function (p) {
      if (p.classification === "fork") return;
      if (!p.github || !p.github.full) return;
      var k = p.github.full.toLowerCase();
      var peers = byRepo[k] || [];
      if (peers.length < 2) return;
      var top = peers.slice().sort(function (a, b) {
        // prefer exact unscoped match to query, then downloads
        var ae = a.name.toLowerCase() === q.toLowerCase() ? 1 : 0;
        var be = b.name.toLowerCase() === q.toLowerCase() ? 1 : 0;
        if (ae !== be) return be - ae;
        var as = a.name.includes("/") ? 0 : 1;
        var bs = b.name.includes("/") ? 0 : 1;
        if (as !== bs) return bs - as;
        return (b.weeklyDownloads || 0) - (a.weeklyDownloads || 0);
      })[0];
      if (top && top.name !== p.name) {
        p.classification = "same-project";
        p.relatedTo = top.name;
        p.reason =
          "Same GitHub repo as " +
          top.name +
          " (" +
          p.github.full +
          ") — likely a platform binary or scoped companion, not a fork.";
      }
    });

    // Pass 3: pick original among remaining
    var contenders = packages.filter(function (p) {
      return p.classification !== "fork" && p.classification !== "same-project";
    });

    // Prefer packages on dominantRepo
    var primary = contenders.filter(function (p) {
      return (
        p.github &&
        p.github.full &&
        dominantRepo &&
        p.github.full.toLowerCase() === dominantRepo
      );
    });
    if (!primary.length) primary = contenders.slice();

    primary.sort(function (a, b) {
      var ae = a.name.toLowerCase() === q.toLowerCase() ? 1 : 0;
      var be = b.name.toLowerCase() === q.toLowerCase() ? 1 : 0;
      if (ae !== be) return be - ae;
      var as = a.name.includes("/") ? 0 : 1;
      var bs = b.name.includes("/") ? 0 : 1;
      if (as !== bs) return bs - as;
      return (b.weeklyDownloads || 0) - (a.weeklyDownloads || 0);
    });

    var original = primary[0] || null;
    if (original) {
      original.classification = "original";
      var why = [];
      if (original.github && original.github.ok && !original.github.fork) {
        why.push("GitHub repo " + original.github.full + " is not a fork");
      }
      if (original.weeklyDownloads != null) {
        why.push(original.weeklyDownloads.toLocaleString() + " weekly downloads");
      }
      if (dominantRepo && original.github && original.github.full.toLowerCase() === dominantRepo) {
        why.push("dominant repo among candidates");
      }
      original.reason = why.length ? why.join("; ") + "." : "Best match among candidates.";
      original.relatedTo = null;
    }

    // Pass 4: remaining contenders → independent vs uncertain
    contenders.forEach(function (p) {
      if (p === original) return;
      if (p.classification === "original") return;

      var similarToOrig =
        original && namesSimilar(p.name, original.name);
      var gap =
        original &&
        orderOfMagnitudeGap(original.weeklyDownloads || 0, p.weeklyDownloads || 0);

      var differentRepo =
        !p.github ||
        !original ||
        !original.github ||
        !p.github.full ||
        !original.github.full ||
        p.github.full.toLowerCase() !== original.github.full.toLowerCase();

      var notForkOfOrig =
        !p.github ||
        !p.github.fork ||
        !original ||
        !original.github ||
        (p.github.parent || "").toLowerCase() !==
          (original.github.full || "").toLowerCase();

      // Independent: similar name, different non-fork repo (e.g. @bext-stack/tsc-rs)
      if (
        similarToOrig &&
        differentRepo &&
        p.github &&
        p.github.ok &&
        !p.github.fork
      ) {
        p.classification = "independent";
        p.relatedTo = original ? original.name : null;
        var bits = [
          "Different GitHub repo (" + p.github.full + "), not a fork",
        ];
        if (p.created && original && original.created) {
          bits.push(
            "publish time is a weak signal only (this package created " +
              p.created.slice(0, 10) +
              ", compared package " +
              original.created.slice(0, 10) +
              ")"
          );
        }
        bits.push("treat as a separate project that shares a name");
        p.reason = bits.join("; ") + ".";
        return;
      }

      if (similarToOrig && gap && differentRepo) {
        p.classification = "uncertain";
        p.relatedTo = original ? original.name : null;
        p.reason =
          "Name similar to " +
          original.name +
          " with much lower downloads, but no GitHub fork link — could be a clone, mirror, or unrelated. Not labeled as typosquat.";
        return;
      }

      if (!similarToOrig) {
        p.classification = "uncertain";
        p.reason = "Appeared in search variants; name not close enough to call related.";
        return;
      }

      p.classification = "uncertain";
      p.reason = "Insufficient GitHub or download signal to classify confidently.";
    });

    // Verdict
    var forks = packages.filter(function (p) {
      return p.classification === "fork";
    });
    var independents = packages.filter(function (p) {
      return p.classification === "independent";
    });

    return {
      original: original ? original.name : null,
      packages: packages,
      summary: {
        original: original ? original.name : null,
        forkCount: forks.length,
        independentCount: independents.length,
        total: packages.length,
      },
    };
  }

  async function gatherPackages(query, onProgress) {
    var variants = generateVariants(query);
    var byName = {};
    var rateLimited = false;

    for (var i = 0; i < variants.length; i++) {
      if (onProgress) {
        onProgress({ phase: "search", variant: variants[i], index: i, total: variants.length });
      }
      try {
        var hits = await searchNpm(variants[i]);
        hits.forEach(function (h) {
          if (!h.name) return;
          if (!byName[h.name]) {
            byName[h.name] = h;
            byName[h.name]._sources = [variants[i]];
          } else {
            byName[h.name]._sources.push(variants[i]);
            // keep higher download stats if present
            if (
              (h.weeklyDownloads || 0) >
              (byName[h.name].weeklyDownloads || 0)
            ) {
              byName[h.name].weeklyDownloads = h.weeklyDownloads;
              byName[h.name].monthlyDownloads = h.monthlyDownloads;
            }
          }
        });
      } catch (e) {
        if (e && e.status === 429) {
          rateLimited = true;
          break;
        }
      }
      await sleep(120);
    }

    var list = Object.keys(byName).map(function (k) {
      return byName[k];
    });

    // Prefer names similar to query; cap list for metadata/GH
    var q = normalizeQuery(query);
    list.sort(function (a, b) {
      var as = namesSimilar(a.name, q) ? 1 : 0;
      var bs = namesSimilar(b.name, q) ? 1 : 0;
      if (as !== bs) return bs - as;
      return (b.weeklyDownloads || 0) - (a.weeklyDownloads || 0);
    });

    // Keep only packages whose unscoped name is similar to the query.
    // Broader search variants are for recall; unrelated mega-packages must not enter classification.
    var kept = [];
    list.forEach(function (p) {
      if (kept.length >= 40) return;
      if (namesSimilar(p.name, q)) {
        kept.push(p);
      }
    });
    // If similarity filter emptied the list (odd query), fall back to exact-ish top hits
    if (!kept.length) {
      list.slice(0, 15).forEach(function (p) {
        kept.push(p);
      });
    }

    // Enrich created dates for top 20
    var enrichN = Math.min(20, kept.length);
    for (var j = 0; j < enrichN; j++) {
      if (onProgress) {
        onProgress({ phase: "meta", name: kept[j].name, index: j, total: enrichN });
      }
      try {
        kept[j].created = await fetchCreated(kept[j].name);
      } catch (e) {
        if (e && e.status === 429) {
          rateLimited = true;
          break;
        }
        kept[j].created = null;
      }
      await sleep(80);
    }

    // GitHub for top N unique repos
    var repoQueue = [];
    var repoSeen = {};
    kept.forEach(function (p) {
      var g = parseGithubRepo(p.repositoryUrl);
      p.githubRef = g;
      if (!g) return;
      var k = g.full.toLowerCase();
      if (repoSeen[k]) return;
      repoSeen[k] = true;
      repoQueue.push(g);
    });
    repoQueue = repoQueue.slice(0, MAX_GH);

    var ghByFull = {};
    for (var g = 0; g < repoQueue.length; g++) {
      if (onProgress) {
        onProgress({
          phase: "github",
          repo: repoQueue[g].full,
          index: g,
          total: repoQueue.length,
        });
      }
      try {
        ghByFull[repoQueue[g].full.toLowerCase()] = await fetchGithub(
          repoQueue[g].owner,
          repoQueue[g].repo
        );
      } catch (e) {
        if (e && e.status === 429) {
          rateLimited = true;
          break;
        }
      }
      await sleep(150);
    }

    kept.forEach(function (p) {
      if (p.githubRef) {
        p.github = ghByFull[p.githubRef.full.toLowerCase()] || {
          full: p.githubRef.full,
          fork: false,
          parent: null,
          ok: false,
        };
      } else {
        p.github = null;
      }
    });

    return { packages: kept, variants: variants, rateLimited: rateLimited };
  }

  async function run(query, onProgress) {
    var q = normalizeQuery(query);
    if (!q) {
      return {
        status: "error",
        error: "empty_query",
        query: q,
        packages: [],
        verdict: null,
      };
    }
    var gathered = await gatherPackages(q, onProgress);
    var result = classify(gathered.packages, q);
    var packagesOut = result.packages.map(function (p) {
      return {
        name: p.name,
        weeklyDownloads: p.weeklyDownloads,
        monthlyDownloads: p.monthlyDownloads,
        created: p.created || null,
        description: p.description,
        repository: p.githubRef ? p.githubRef.full : null,
        repositoryUrl: p.repositoryUrl || null,
        npmUrl: p.npmUrl,
        githubFork: p.github ? !!p.github.fork : null,
        githubParent: p.github ? p.github.parent : null,
        classification: p.classification,
        relatedTo: p.relatedTo,
        reason: p.reason,
        searchSources: p._sources || [],
      };
    });

    // Sort for display: original, same-project, fork, independent, uncertain
    var order = { original: 0, "same-project": 1, fork: 2, independent: 3, uncertain: 4 };
    packagesOut.sort(function (a, b) {
      var ao = order[a.classification] != null ? order[a.classification] : 9;
      var bo = order[b.classification] != null ? order[b.classification] : 9;
      if (ao !== bo) return ao - bo;
      return (b.weeklyDownloads || 0) - (a.weeklyDownloads || 0);
    });

    return {
      status: gathered.rateLimited ? "rate_limited" : "ok",
      query: q,
      variants: gathered.variants,
      packages: packagesOut,
      verdict: {
        original: result.summary.original,
        forkCount: result.summary.forkCount,
        independentCount: result.summary.independentCount,
        total: result.summary.total,
      },
      notes: [
        "Not a typosquat scanner — answers which same/near-name package is the original.",
        "Judgment: GitHub fork parent > download order-of-magnitude > repo ownership > publish time (weak).",
        "Independent same-name projects are labeled separately (not fork, not typosquat).",
      ],
    };
  }

  var api = {
    run: run,
    classify: classify,
    generateVariants: generateVariants,
    parseGithubRepo: parseGithubRepo,
    namesSimilar: namesSimilar,
    normalizeQuery: normalizeQuery,
    setGithubToken: setGithubToken,
  };

  root.NpmOriginal = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
