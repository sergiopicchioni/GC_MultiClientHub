/* ==========================================================================
   License & Access Analyzer — Compute Engine (Web Worker + Main-Thread Fallback)
   ========================================================================== */
(function (root) {
  'use strict';

  const BILLABLE_30M_MS = 1800000;
  const CX_TIERS = ['CX4', 'CX3', 'CX2', 'CX1'];

  function clampAndMergeIntervals(rawIntervals, windowStartMs, windowEndMs, zombieCapMs) {
    if (!rawIntervals || !rawIntervals.length) {
      return { merged: [], totalMs: 0, maxSessionMs: 0, cappedCount: 0 };
    }
    const clamped = [];
    for (let i = 0; i < rawIntervals.length; i++) {
      const pair = rawIntervals[i];
      const s = Math.max(windowStartMs, pair[0]);
      const e = Math.min(windowEndMs, pair[1]);
      if (e > s) clamped.push([s, e]);
    }
    if (!clamped.length) {
      return { merged: [], totalMs: 0, maxSessionMs: 0, cappedCount: 0 };
    }
    clamped.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    const merged = [clamped[0].slice()];
    for (let i = 1; i < clamped.length; i++) {
      const cur = clamped[i];
      const last = merged[merged.length - 1];
      if (cur[0] <= last[1]) {
        if (cur[1] > last[1]) last[1] = cur[1];
      } else {
        merged.push([cur[0], cur[1]]);
      }
    }

    let totalMs = 0;
    let maxSessionMs = 0;
    let cappedCount = 0;

    for (let i = 0; i < merged.length; i++) {
      let dur = merged[i][1] - merged[i][0];
      if (zombieCapMs > 0 && dur > zombieCapMs) {
        merged[i][1] = merged[i][0] + zombieCapMs;
        dur = zombieCapMs;
        cappedCount++;
      }
      totalMs += dur;
      if (dur > maxSessionMs) maxSessionMs = dur;
    }

    return { merged, totalMs, maxSessionMs, cappedCount };
  }

  function runSweepLine(userIntervalsList, windowStartMs, windowEndMs, bucketMs, tzOffsetMin, includeDetails) {
    const events = [];
    for (let u = 0; u < userIntervalsList.length; u++) {
      const intervals = userIntervalsList[u];
      for (let i = 0; i < intervals.length; i++) {
        const s = intervals[i][0];
        const e = intervals[i][1];
        if (e > s) {
          events.push([s, 1]);
          events.push([e, -1]);
        }
      }
    }

    if (!events.length) {
      const numBuckets = Math.max(1, Math.ceil((windowEndMs - windowStartMs) / bucketMs));
      const emptySeries = includeDetails ? new Array(numBuckets) : null;
      if (includeDetails) {
        for (let b = 0; b < numBuckets; b++) {
          emptySeries[b] = { ts: windowStartMs + b * bucketMs, max: 0, avg: 0 };
        }
      }
      return {
        peakAbsolute: 0,
        peakBillable30m: 0,
        timeSeries: emptySeries,
        loadDurationCurve: includeDetails ? [[0, 0]] : null,
        heatmapMatrix: includeDetails ? createEmptyHeatmap() : null
      };
    }

    // Critical tie-break: -1 before +1 at identical timestamps
    events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    const durationAtK = new Map();
    let peakAbsolute = 0;
    let curK = 0;
    let prevT = events[0][0];

    const numBuckets = includeDetails ? Math.max(1, Math.ceil((windowEndMs - windowStartMs) / bucketMs)) : 0;
    const bucketMax = includeDetails ? new Int32Array(numBuckets) : null;
    const bucketArea = includeDetails ? new Float64Array(numBuckets) : null;
    const heatmap = includeDetails ? createEmptyHeatmapArray() : null;
    const tzMs = (tzOffsetMin || 0) * 60000;

    for (let i = 0; i < events.length; i++) {
      const t = events[i][0];
      const delta = events[i][1];
      const dt = t - prevT;

      if (dt > 0 && curK > 0) {
        durationAtK.set(curK, (durationAtK.get(curK) || 0) + dt);
        if (curK > peakAbsolute) peakAbsolute = curK;

        if (includeDetails) {
          // Distribute interval [prevT, t) across buckets
          let bIdx = Math.floor((prevT - windowStartMs) / bucketMs);
          if (bIdx < 0) bIdx = 0;
          let cursor = prevT;
          while (cursor < t && bIdx < numBuckets) {
            const bEnd = windowStartMs + (bIdx + 1) * bucketMs;
            const segEnd = t < bEnd ? t : bEnd;
            const segDt = segEnd - cursor;
            if (segDt > 0) {
              if (curK > bucketMax[bIdx]) bucketMax[bIdx] = curK;
              bucketArea[bIdx] += curK * segDt;
            }
            cursor = segEnd;
            bIdx++;
          }

          // Update 7x24 heatmap by stepping through hour boundaries
          let hCursor = prevT;
          while (hCursor < t) {
            const shifted = new Date(hCursor + tzMs);
            const jsDay = shifted.getUTCDay(); // 0=Sun..6=Sat
            const monDay = (jsDay + 6) % 7; // 0=Mon..6=Sun
            const hour = shifted.getUTCHours();
            if (curK > heatmap[monDay][hour]) heatmap[monDay][hour] = curK;
            const nextHourBoundary = hCursor - (shifted.getUTCMinutes() * 60000 + shifted.getUTCSeconds() * 1000 + shifted.getUTCMilliseconds()) + 3600000;
            hCursor = nextHourBoundary < t ? nextHourBoundary : t;
          }
        }
      }

      curK += delta;
      if (curK > peakAbsolute) peakAbsolute = curK;
      prevT = t;
    }

    // Billable 30m threshold (non-contiguous cumulative >= 1,800,000 ms)
    let cumMs = 0;
    let peakBillable30m = 0;
    const loadDurationCurve = includeDetails ? [] : null;
    for (let k = peakAbsolute; k >= 1; k--) {
      cumMs += (durationAtK.get(k) || 0);
      if (peakBillable30m === 0 && cumMs >= BILLABLE_30M_MS) {
        peakBillable30m = k;
      }
      if (includeDetails) {
        loadDurationCurve.push([Math.round((cumMs / 60000) * 10) / 10, k]);
      }
    }
    if (includeDetails && !loadDurationCurve.length) {
      loadDurationCurve.push([0, 0]);
    }

    let timeSeries = null;
    let heatmapMatrix = null;
    if (includeDetails) {
      timeSeries = new Array(numBuckets);
      for (let b = 0; b < numBuckets; b++) {
        const bStart = windowStartMs + b * bucketMs;
        const bEnd = Math.min(windowEndMs, bStart + bucketMs);
        const span = Math.max(1, bEnd - bStart);
        timeSeries[b] = {
          ts: bStart,
          max: bucketMax[b],
          avg: Math.round((bucketArea[b] / span) * 10) / 10
        };
      }
      heatmapMatrix = [];
      for (let d = 0; d < 7; d++) {
        for (let h = 0; h < 24; h++) {
          heatmapMatrix.push([h, d, heatmap[d][h]]);
        }
      }
    }

    return { peakAbsolute, peakBillable30m, timeSeries, loadDurationCurve, heatmapMatrix };
  }

  function createEmptyHeatmapArray() {
    const arr = new Array(7);
    for (let d = 0; d < 7; d++) arr[d] = new Int32Array(24);
    return arr;
  }

  function createEmptyHeatmap() {
    const out = [];
    for (let d = 0; d < 7; d++) {
      for (let h = 0; h < 24; h++) out.push([h, d, 0]);
    }
    return out;
  }

  function getCalendarMonthRanges(windowStartMs, windowEndMs) {
    const ranges = [];
    let cur = new Date(windowStartMs);
    while (cur.getTime() < windowEndMs) {
      const y = cur.getUTCFullYear();
      const m = cur.getUTCMonth();
      const nextMonthStart = Date.UTC(y, m + 1, 1, 0, 0, 0, 0);
      const segStart = cur.getTime();
      const segEnd = Math.min(windowEndMs, nextMonthStart);
      if (segEnd > segStart) {
        ranges.push({
          label: `${y}-${String(m + 1).padStart(2, '0')}`,
          startMs: segStart,
          endMs: segEnd
        });
      }
      cur = new Date(nextMonthStart);
    }
    return ranges;
  }

  function computeMonthlyPeak30m(userIntervalsList, windowStartMs, windowEndMs) {
    const months = getCalendarMonthRanges(windowStartMs, windowEndMs);
    if (months.length <= 1) {
      const res = runSweepLine(userIntervalsList, windowStartMs, windowEndMs, windowEndMs - windowStartMs, 0, false);
      return { maxMonthly30m: res.peakBillable30m, avgMonthly30m: res.peakBillable30m, monthsCount: 1 };
    }
    let maxP = 0;
    let sumP = 0;
    for (let m = 0; m < months.length; m++) {
      const rng = months[m];
      const sliced = [];
      for (let u = 0; u < userIntervalsList.length; u++) {
        const list = userIntervalsList[u];
        const uSliced = [];
        for (let i = 0; i < list.length; i++) {
          const s = Math.max(rng.startMs, list[i][0]);
          const e = Math.min(rng.endMs, list[i][1]);
          if (e > s) uSliced.push([s, e]);
        }
        if (uSliced.length) sliced.push(uSliced);
      }
      const res = runSweepLine(sliced, rng.startMs, rng.endMs, rng.endMs - rng.startMs, 0, false);
      if (res.peakBillable30m > maxP) maxP = res.peakBillable30m;
      sumP += res.peakBillable30m;
    }
    return {
      maxMonthly30m: maxP,
      avgMonthly30m: Math.round((sumP / months.length) * 10) / 10,
      monthsCount: months.length
    };
  }

  function countDistinctDays(mergedIntervals, tzOffsetMin) {
    if (!mergedIntervals.length) return 0;
    const tzMs = (tzOffsetMin || 0) * 60000;
    const days = new Set();
    for (let i = 0; i < mergedIntervals.length; i++) {
      let cur = mergedIntervals[i][0];
      const end = mergedIntervals[i][1];
      while (cur < end) {
        const d = new Date(cur + tzMs);
        days.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`);
        const nextDay = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - tzMs;
        cur = nextDay < end ? nextDay : end;
      }
    }
    return days.size;
  }

  function filterAndPrepareUsers(payload) {
    const {
      windowStartMs,
      windowEndMs,
      tzOffsetMin,
      usersMeta,
      presenceByUser,
      interactingByUser,
      filters,
      zombieCapHours,
      roundingMode
    } = payload;

    const zombieCapMs = zombieCapHours > 0 ? zombieCapHours * 3600000 : 0;
    const windowDays = Math.max(1, (windowEndMs - windowStartMs) / 86400000);
    const monthlyFactor = 30 / windowDays;

    const prepared = [];
    let excludedNonCx = 0;
    let totalZombieSessions = 0;
    let totalZombieUsers = 0;

    for (let i = 0; i < usersMeta.length; i++) {
      const u = usersMeta[i];
      if (filters.onlyCx && !u.isCxUser) {
        excludedNonCx++;
        continue;
      }
      if (filters.tier && filters.tier !== 'ALL' && u.tier !== filters.tier) continue;
      if (filters.divisionId && filters.divisionId !== 'ALL' && u.divisionId !== filters.divisionId) continue;
      if (filters.roleId && filters.roleId !== 'ALL' && (!u.roleIds || !u.roleIds.includes(filters.roleId))) continue;

      const rawPres = presenceByUser[u.id] || [];
      const rawInt = interactingByUser[u.id] || [];
      const pres = clampAndMergeIntervals(rawPres, windowStartMs, windowEndMs, zombieCapMs);
      const inter = clampAndMergeIntervals(rawInt, windowStartMs, windowEndMs, 0);

      // Exclude inactive/deleted users who had zero activity in the window
      const isInactive = u.state !== 'active';
      if (isInactive && pres.totalMs === 0 && inter.totalMs === 0) continue;

      if (pres.cappedCount > 0) {
        totalZombieSessions += pres.cappedCount;
        totalZombieUsers++;
      }

      const onlineHours = Math.round((pres.totalMs / 3600000) * 100) / 100;
      const maxSessionHours = Math.round((pres.maxSessionMs / 3600000) * 100) / 100;
      const rawIntHours = inter.totalMs / 3600000;
      const rawBilledHours = roundingMode === 'exact' ? rawIntHours : Math.ceil(rawIntHours);
      const interactingHoursExact = Math.round(rawIntHours * monthlyFactor * 100) / 100;
      const interactingHoursBilled = Math.round(rawBilledHours * monthlyFactor * 100) / 100;
      const activeDays = countDistinctDays(pres.merged, tzOffsetMin);
      const hourlyEligible = inter.totalMs > 0;

      prepared.push({
        id: u.id,
        name: u.name,
        email: u.email,
        state: u.state,
        tier: u.tier,
        isCxUser: u.isCxUser,
        hasHourlyAddon: u.hasHourlyAddon,
        divisionId: u.divisionId,
        divisionName: u.divisionName,
        roleIds: u.roleIds || [],
        roleNames: u.roleNames || [],
        hasOpenSession: !!u.hasOpenSession,
        presenceMerged: pres.merged,
        onlineMs: pres.totalMs,
        onlineHours,
        maxSessionHours,
        zombieCappedCount: pres.cappedCount,
        interactingMs: inter.totalMs,
        interactingHoursExact,
        interactingHoursBilled,
        activeDays,
        hourlyEligible,
        recommendation: 'Named'
      });
    }

    return {
      prepared,
      excludedNonCx,
      totalZombieSessions,
      totalZombieUsers,
      windowDays,
      monthlyFactor
    };
  }

  function computeEconomics(prepared, windowStartMs, windowEndMs, rateCard, namedBasis, minCommit, hMax, tierPeaks30m) {
    const floor = (val) => Math.max(minCommit || 0, Math.round(val * 100) / 100);

    let pureNamedCost = 0;
    let pureConcCost = 0;
    let pureHourlyCost = 0;
    let hybridNamedHourlyCost = 0;
    let hourlyCandidatesCount = 0;
    let nonEligibleCount = 0;
    let cxUsersCount = 0;

    const remainingByTier = {};
    for (let t = 0; t < CX_TIERS.length; t++) remainingByTier[CX_TIERS[t]] = [];

    for (let i = 0; i < prepared.length; i++) {
      const u = prepared[i];
      if (!u.isCxUser) {
        u.recommendation = u.onlineMs > 0 ? 'Non-CX' : 'Dormiente';
        continue;
      }
      cxUsersCount++;
      const rc = rateCard[u.tier] || { named: 0, concurrent: 0, hourly: 0 };
      const isActiveUser = u.onlineMs > 0 || u.interactingMs > 0;
      const isProvisionedActive = u.state === 'active';

      // Scenario 1: Pure Named
      if (namedBasis === 'active') {
        if (isActiveUser) pureNamedCost += rc.named;
      } else {
        if (isProvisionedActive || isActiveUser) pureNamedCost += rc.named;
      }

      // Dormant users (no activity at all)
      if (!isActiveUser) {
        u.recommendation = 'Dormiente';
        continue;
      }

      if (!u.hourlyEligible) {
        nonEligibleCount++;
        u.recommendation = 'Admin/Non-Eligible';
        pureHourlyCost += rc.named;
        hybridNamedHourlyCost += rc.named;
        remainingByTier[u.tier].push(u.presenceMerged);
      } else {
        const hCost = u.interactingHoursBilled * rc.hourly;
        pureHourlyCost += hCost;
        if (hCost < rc.named) {
          hybridNamedHourlyCost += hCost;
          u.recommendation = 'Hourly';
          hourlyCandidatesCount++;
        } else {
          hybridNamedHourlyCost += rc.named;
          u.recommendation = 'Named';
        }

        if (u.interactingHoursBilled > hMax) {
          remainingByTier[u.tier].push(u.presenceMerged);
        }
      }
    }

    // Scenario 2: Pure Concurrent
    for (let t = 0; t < CX_TIERS.length; t++) {
      const tier = CX_TIERS[t];
      const rc = rateCard[tier] || { concurrent: 0 };
      pureConcCost += (tierPeaks30m[tier] || 0) * rc.concurrent;
    }

    // Scenario 5: Hybrid Concurrent + Hourly (with threshold hMax)
    let hybridConcHourlyCost = 0;
    let movedToHourlyConc = 0;
    let newPeak30mTotal = 0;

    for (let i = 0; i < prepared.length; i++) {
      const u = prepared[i];
      if (!u.isCxUser) continue;
      const isActiveUser = u.onlineMs > 0 || u.interactingMs > 0;
      if (!isActiveUser) continue;
      if (u.hourlyEligible && u.interactingHoursBilled <= hMax) {
        const rc = rateCard[u.tier] || { hourly: 0 };
        hybridConcHourlyCost += u.interactingHoursBilled * rc.hourly;
        movedToHourlyConc++;
      }
    }

    for (let t = 0; t < CX_TIERS.length; t++) {
      const tier = CX_TIERS[t];
      const rc = rateCard[tier] || { concurrent: 0 };
      const rem = remainingByTier[tier];
      if (rem.length) {
        const mp = computeMonthlyPeak30m(rem, windowStartMs, windowEndMs);
        hybridConcHourlyCost += mp.maxMonthly30m * rc.concurrent;
        newPeak30mTotal += mp.maxMonthly30m;
      }
    }

    const scenarios = [
      {
        id: 'pure_named',
        name: '1. Pure Named',
        monthlyCost: floor(pureNamedCost),
        note: namedBasis === 'active' ? 'Solo su utenti attivi' : 'Include licenze dormienti'
      },
      {
        id: 'pure_concurrent',
        name: '2. Pure Concurrent',
        monthlyCost: floor(pureConcCost),
        note: 'Modello org-wide CX1–CX4 (picco 30m per tier)'
      },
      {
        id: 'pure_hourly',
        name: '3. Pure Hourly (Benchmark)',
        monthlyCost: floor(pureHourlyCost),
        note: `${nonEligibleCount} non-eleggibili (Admin/Sup) su licenza base`
      },
      {
        id: 'hybrid_named_hourly',
        name: '4. Hybrid: Named + Hourly',
        monthlyCost: floor(hybridNamedHourlyCost),
        note: `${hourlyCandidatesCount} agenti ottimali su Hourly`
      },
      {
        id: 'hybrid_conc_hourly',
        name: `5. Hybrid: Concurrent + Hourly (≤${hMax}h)`,
        monthlyCost: floor(hybridConcHourlyCost),
        note: `${movedToHourlyConc} agenti su Hourly; nuovo picco ~${newPeak30mTotal}`
      }
    ];

    let bestCost = Infinity;
    let bestId = scenarios[0].id;
    for (let s = 0; s < scenarios.length; s++) {
      if (scenarios[s].monthlyCost < bestCost) {
        bestCost = scenarios[s].monthlyCost;
        bestId = scenarios[s].id;
      }
    }

    for (let s = 0; s < scenarios.length; s++) {
      scenarios[s].annualCost = Math.round(scenarios[s].monthlyCost * 12 * 100) / 100;
      scenarios[s].deltaVsBest = Math.round((scenarios[s].monthlyCost - bestCost) * 100) / 100;
      scenarios[s].isBest = scenarios[s].id === bestId;
    }

    return {
      scenarios,
      bestScenarioId: bestId,
      bestMonthlyCost: bestCost,
      cxUsersCount,
      nonEligibleCount,
      hourlyCandidatesCount,
      movedToHourlyConc,
      newPeak30mTotal
    };
  }

  function compute(payload) {
    const t0 = Date.now();
    const {
      windowStartMs,
      windowEndMs,
      tzOffsetMin,
      bucketMs,
      groupBy,
      rateCard,
      namedBasis,
      minCommit,
      hybridConcurrentMaxHours
    } = payload;

    const prep = filterAndPrepareUsers(payload);
    const prepared = prep.prepared;

    let provisionedActive = 0;
    let inactiveWithActivity = 0;
    let namedActive = 0;
    let totalInteractingHours = 0;
    const allPresence = [];

    const tierPresence = { CX4: [], CX3: [], CX2: [], CX1: [], NON_CX: [] };

    for (let i = 0; i < prepared.length; i++) {
      const u = prepared[i];
      if (u.state === 'active') provisionedActive++;
      else inactiveWithActivity++;

      if (u.onlineMs > 0 || u.interactingMs > 0) namedActive++;
      totalInteractingHours += u.interactingHoursExact;
      allPresence.push(u.presenceMerged);
      if (tierPresence[u.tier]) tierPresence[u.tier].push(u.presenceMerged);
    }

    const dormantCount = Math.max(0, provisionedActive - namedActive);
    const globalSweep = runSweepLine(allPresence, windowStartMs, windowEndMs, bucketMs, tzOffsetMin, true);
    const globalMonthly = computeMonthlyPeak30m(allPresence, windowStartMs, windowEndMs);

    // Tier monthly 30m peaks for accurate Concurrent pricing
    const tierPeaks30m = {};
    for (let t = 0; t < CX_TIERS.length; t++) {
      const tier = CX_TIERS[t];
      const mp = computeMonthlyPeak30m(tierPresence[tier], windowStartMs, windowEndMs);
      tierPeaks30m[tier] = mp.maxMonthly30m;
    }

    // Groupings for chart & summary table
    const groupMap = new Map();
    const addToGroup = (key, label, u) => {
      let g = groupMap.get(key);
      if (!g) {
        g = { key, label, provisioned: 0, active: 0, dormant: 0, interactingHours: 0, intervals: [] };
        groupMap.set(key, g);
      }
      if (u.state === 'active') g.provisioned++;
      if (u.onlineMs > 0 || u.interactingMs > 0) g.active++;
      g.interactingHours += u.interactingHoursExact;
      g.intervals.push(u.presenceMerged);
    };

    const isStackable = groupBy !== 'ROLE';
    if (groupBy === 'TOTAL') {
      for (let i = 0; i < prepared.length; i++) addToGroup('TOTAL', 'Totale Perimetro', prepared[i]);
    } else if (groupBy === 'TIER') {
      for (let i = 0; i < prepared.length; i++) addToGroup(prepared[i].tier, prepared[i].tier, prepared[i]);
    } else if (groupBy === 'DIVISION') {
      for (let i = 0; i < prepared.length; i++) {
        const u = prepared[i];
        addToGroup(u.divisionId || 'NONE', u.divisionName || 'Senza Division', u);
      }
    } else if (groupBy === 'ROLE') {
      for (let i = 0; i < prepared.length; i++) {
        const u = prepared[i];
        if (!u.roleIds.length) {
          addToGroup('NO_ROLE', 'Nessun Ruolo', u);
        } else {
          for (let r = 0; r < u.roleIds.length; r++) {
            addToGroup(u.roleIds[r], u.roleNames[r] || u.roleIds[r], u);
          }
        }
      }
    }

    const groupSummary = [];
    const seriesList = [];
    let sumGroupPeaks30m = 0;

    if (groupBy === 'TOTAL') {
      const g = groupMap.get('TOTAL');
      groupSummary.push({
        label: 'Totale Perimetro',
        provisioned: provisionedActive,
        active: namedActive,
        dormant: dormantCount,
        peakAbsolute: globalSweep.peakAbsolute,
        peakBillable30m: globalSweep.peakBillable30m,
        interactingHours: Math.round(totalInteractingHours * 10) / 10
      });
      seriesList.push({
        name: 'Utenti Concorrenti (Max)',
        data: globalSweep.timeSeries.map((b) => [b.ts, b.max])
      });
    } else {
      const entries = Array.from(groupMap.values());
      entries.sort((a, b) => b.active - a.active || a.label.localeCompare(b.label));
      const maxChartGroups = 15;
      for (let i = 0; i < entries.length; i++) {
        const g = entries[i];
        g.dormant = Math.max(0, g.provisioned - g.active);
        const includeSeries = i < maxChartGroups;
        const sw = runSweepLine(g.intervals, windowStartMs, windowEndMs, bucketMs, tzOffsetMin, includeSeries);
        sumGroupPeaks30m += sw.peakBillable30m;
        groupSummary.push({
          label: g.label,
          provisioned: g.provisioned,
          active: g.active,
          dormant: g.dormant,
          peakAbsolute: sw.peakAbsolute,
          peakBillable30m: sw.peakBillable30m,
          interactingHours: Math.round(g.interactingHours * 10) / 10
        });
        if (includeSeries && sw.timeSeries) {
          seriesList.push({
            name: g.label,
            data: sw.timeSeries.map((b) => [b.ts, b.max])
          });
        }
      }
    }

    const economics = computeEconomics(
      prepared,
      windowStartMs,
      windowEndMs,
      rateCard,
      namedBasis,
      minCommit,
      hybridConcurrentMaxHours,
      tierPeaks30m
    );

    const anomalies = [];
    const userRows = [];
    for (let i = 0; i < prepared.length; i++) {
      const u = prepared[i];
      if (u.state === 'active' && u.onlineMs === 0 && u.interactingMs === 0) {
        anomalies.push({
          name: u.name,
          tier: u.tier,
          divisionName: u.divisionName,
          type: 'Dormiente',
          detail: '0 accessi nel periodo analizzato'
        });
      }
      if (u.zombieCappedCount > 0 || u.hasOpenSession) {
        anomalies.push({
          name: u.name,
          tier: u.tier,
          divisionName: u.divisionName,
          type: u.zombieCappedCount > 0 ? 'Sessione Zombie' : 'Sessione Aperta',
          detail: u.zombieCappedCount > 0
            ? `${u.zombieCappedCount} sessioni troncate (max ${u.maxSessionHours}h)`
            : `Sessione senza endTime (max ${u.maxSessionHours}h)`
        });
      }
      userRows.push({
        id: u.id,
        name: u.name,
        email: u.email,
        tier: u.tier,
        divisionName: u.divisionName,
        roleNames: u.roleNames.join(', '),
        state: u.state,
        activeDays: u.activeDays,
        onlineHours: u.onlineHours,
        maxSessionHours: u.maxSessionHours,
        interactingHoursBilled: u.interactingHoursBilled,
        hourlyEligible: u.hourlyEligible,
        recommendation: u.recommendation
      });
    }

    const kpis = {
      provisionedActive,
      inactiveWithActivity,
      namedActive,
      dormantCount,
      dormantPct: provisionedActive > 0 ? Math.round((dormantCount / provisionedActive) * 1000) / 10 : 0,
      peakAbsolute: globalSweep.peakAbsolute,
      peakBillable30m: globalSweep.peakBillable30m,
      peakMonthlyMax30m: globalMonthly.maxMonthly30m,
      peakMonthlyAvg30m: globalMonthly.avgMonthly30m,
      monthsCount: globalMonthly.monthsCount,
      concurrencyRatioPct: namedActive > 0 ? Math.round((globalSweep.peakBillable30m / namedActive) * 1000) / 10 : 0,
      totalInteractingHours: Math.round(totalInteractingHours * 10) / 10,
      avgInteractingPerActive: namedActive > 0 ? Math.round((totalInteractingHours / namedActive) * 10) / 10 : 0,
      excludedNonCx: prep.excludedNonCx,
      totalZombieSessions: prep.totalZombieSessions,
      totalZombieUsers: prep.totalZombieUsers,
      windowDays: Math.round(prep.windowDays * 10) / 10,
      isProjected30d: Math.abs(prep.windowDays - 30) > 1.5,
      sumGroupPeaks30m
    };

    return {
      kpis,
      timeSeries: {
        isStackable,
        series: seriesList
      },
      loadDurationCurve: globalSweep.loadDurationCurve,
      heatmapMatrix: globalSweep.heatmapMatrix,
      groupSummary,
      userRows,
      anomalies,
      economics,
      computeTimeMs: Date.now() - t0
    };
  }

  function optimizeHybridConcurrent(payload) {
    const {
      windowStartMs,
      windowEndMs,
      rateCard,
      namedBasis,
      minCommit
    } = payload;

    const prep = filterAndPrepareUsers(payload);
    const prepared = prep.prepared;

    // Precompute tierPeaks30m for Pure Concurrent baseline
    const tierPresence = { CX4: [], CX3: [], CX2: [], CX1: [] };
    for (let i = 0; i < prepared.length; i++) {
      const u = prepared[i];
      if (u.isCxUser && tierPresence[u.tier]) tierPresence[u.tier].push(u.presenceMerged);
    }
    const tierPeaks30m = {};
    for (let t = 0; t < CX_TIERS.length; t++) {
      const tier = CX_TIERS[t];
      tierPeaks30m[tier] = computeMonthlyPeak30m(tierPresence[tier], windowStartMs, windowEndMs).maxMonthly30m;
    }

    const curve = [];
    let bestHMax = 0;
    let bestCost = Infinity;

    for (let h = 0; h <= 120; h += 5) {
      const res = computeEconomics(prepared, windowStartMs, windowEndMs, rateCard, namedBasis, minCommit, h, tierPeaks30m);
      const scen = res.scenarios.find((s) => s.id === 'hybrid_conc_hourly');
      const cost = scen ? scen.monthlyCost : Infinity;
      curve.push({
        hMax: h,
        totalCost: cost,
        movedUsers: res.movedToHourlyConc,
        newPeak30m: res.newPeak30mTotal
      });
      if (cost < bestCost) {
        bestCost = cost;
        bestHMax = h;
      }
    }

    return { bestHMax, bestCost, curve };
  }

  root.LicenseAnalyzerEngine = {
    compute,
    optimizeHybridConcurrent
  };

  if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
    root.onmessage = function (ev) {
      const msg = ev.data || {};
      try {
        if (msg.type === 'COMPUTE') {
          const result = compute(msg.payload);
          root.postMessage({ type: 'RESULT', reqId: msg.reqId, payload: result });
        } else if (msg.type === 'OPTIMIZE_HYBRID_CONCURRENT') {
          const result = optimizeHybridConcurrent(msg.payload);
          root.postMessage({ type: 'OPTIMIZE_RESULT', reqId: msg.reqId, payload: result });
        }
      } catch (err) {
        root.postMessage({ type: 'ERROR', reqId: msg.reqId, error: err && err.message ? err.message : String(err) });
      }
    };
  }
})(typeof self !== 'undefined' ? self : this);
