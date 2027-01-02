/**
 * Control Flow Graph (CFG) builder over a NormalizedFlow IR.
 * Computes active edges (excluding disabled branches/nodes), reachable containers/nodes
 * from entryNodeId, unreachable containers, and internal container cycles.
 */

export function buildControlFlowGraph(normalizedFlow) {
  const containers = normalizedFlow?.containers || [];
  const nodes = normalizedFlow?.nodes || [];
  const entryContainerId = normalizedFlow?.entryNodeId || null;

  const containerById = new Map(containers.map((c) => [c.id, c]));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  // Container-level adjacency (ignoring disabled actions/branches)
  const containerAdj = new Map(containers.map((c) => [c.id, new Set()]));
  const nodeAdj = new Map(nodes.map((n) => [n.id, new Set()]));

  for (const c of containers) {
    if (c.isDisabled) continue;
    const cEdges = containerAdj.get(c.id);

    for (const mj of c.menuJumps || []) {
      if (!mj.isDisabled && mj.targetContainerId && containerById.has(mj.targetContainerId)) {
        cEdges.add(mj.targetContainerId);
      }
    }

    // Wire container entry via startActionId (real Architect JSON) or first action fallback
    const firstActionId = c.startActionId || c.actionIds?.[0];
    if (firstActionId && nodeById.has(firstActionId) && !nodeById.get(firstActionId).isDisabled) {
      for (const nId of c.actionIds) {
        const node = nodeById.get(nId);
        if (!node || node.isDisabled) continue;
        const nEdges = nodeAdj.get(node.id);

        if (node.targetContainerId && containerById.has(node.targetContainerId)) {
          cEdges.add(node.targetContainerId);
          const targetC = containerById.get(node.targetContainerId);
          const targetEntry = targetC?.startActionId || targetC?.actionIds?.[0];
          if (targetEntry) {
            nEdges.add(targetEntry);
          }
        }

        for (const out of node.outputs || []) {
          if (out.isDisabled) continue;
          if (out.nextNodeId && nodeById.has(out.nextNodeId)) {
            nEdges.add(out.nextNodeId);
          }
          if (out.targetContainerId && containerById.has(out.targetContainerId)) {
            cEdges.add(out.targetContainerId);
          }
        }

        if (node.fallThroughNodeId && nodeById.has(node.fallThroughNodeId)) {
          nEdges.add(node.fallThroughNodeId);
        }
      }
    }
  }

  // Event handling global target counts as reachable entry
  const eventTargetId = normalizedFlow?.eventHandling?.targetContainerId;
  const reachabilityComplete = Boolean(entryContainerId) &&
    !(normalizedFlow?.parseWarnings || []).some((w) => w.code === 'UNRESOLVED_INITIAL_SEQUENCE');

  const reachableContainerIds = new Set();
  const reachableNodeIds = new Set();

  if (entryContainerId && containerById.has(entryContainerId)) {
    const queue = [entryContainerId];
    if (eventTargetId && containerById.has(eventTargetId)) {
      queue.push(eventTargetId);
    }

    while (queue.length > 0) {
      const currId = queue.shift();
      if (reachableContainerIds.has(currId)) continue;
      reachableContainerIds.add(currId);

      const container = containerById.get(currId);
      const entryActionIds = [];
      if (container?.startActionId) entryActionIds.push(container.startActionId);
      else if (container?.menuEntryActionIds?.length > 0) entryActionIds.push(...container.menuEntryActionIds);
      else if (container?.actionIds?.[0]) entryActionIds.push(container.actionIds[0]);

      if (container && entryActionIds.length > 0) {
        const nQueue = [...entryActionIds];
        while (nQueue.length > 0) {
          const nid = nQueue.shift();
          if (reachableNodeIds.has(nid)) continue;
          const node = nodeById.get(nid);
          if (!node || node.isDisabled) continue;
          reachableNodeIds.add(nid);
          for (const nextNid of nodeAdj.get(nid) || []) {
            if (!reachableNodeIds.has(nextNid)) nQueue.push(nextNid);
          }
        }
      }

      for (const nextCid of containerAdj.get(currId) || []) {
        if (!reachableContainerIds.has(nextCid)) {
          queue.push(nextCid);
        }
      }
    }
  }

  // Detect internal container cycles via DFS on containerAdj
  const internalCycles = [];
  const state = new Map(); // 0/undefined=unvisited, 1=visiting, 2=done
  const stack = [];

  const dfsCycle = (cid) => {
    state.set(cid, 1);
    stack.push(cid);
    for (const nextCid of containerAdj.get(cid) || []) {
      const st = state.get(nextCid);
      if (st === 1) {
        const startIdx = stack.indexOf(nextCid);
        if (startIdx !== -1) {
          const cycleIds = [...stack.slice(startIdx), nextCid];
          internalCycles.push(
            cycleIds.map((id) => ({
              id,
              name: containerById.get(id)?.name || id
            }))
          );
        }
      } else if (!st) {
        dfsCycle(nextCid);
      }
    }
    stack.pop();
    state.set(cid, 2);
  };

  for (const c of containers) {
    if (!state.get(c.id) && !c.isDisabled) {
      dfsCycle(c.id);
    }
  }

  const unreachableContainers = reachabilityComplete
    ? containers.filter((c) => !c.isDisabled && !reachableContainerIds.has(c.id))
    : [];

  return {
    reachabilityComplete,
    entryContainerId,
    reachableContainerIds,
    reachableNodeIds,
    unreachableContainers,
    internalCycles
  };
}
