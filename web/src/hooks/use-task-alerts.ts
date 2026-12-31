"use client";

import * as React from "react";

import { api } from "@/lib/api";
import { findingAlertKey } from "@/lib/task-alerts";
import type { Finding, TaskIntelligence } from "@/lib/types";

// Unread counters for the task page: new findings and new task intelligence are
// flagged until the user views the item. State is kept per task in localStorage so
// the markers survive refreshes and page navigation; the poller keeps the flags up
// to date while the task page is open, even when a different tab is showing.
const POLL_MS = 5000;
const STORAGE_PREFIX = "artex_task_alerts:v1:";

type AlertKind = "findings" | "intelligence";

type KindState = {
  initialized: boolean;
  // Highest numeric id the poller has observed so far.
  known: number;
  // Observed ids that arrived after `known` and have not been viewed yet.
  unread: string[];
  // Ids viewed before the poller saw them (the click can beat the poll), so the
  // next poll does not flag them as unread.
  viewed: string[];
};

type AlertState = Record<AlertKind, KindState>;

function emptyKind(): KindState {
  return { initialized: false, known: 0, unread: [], viewed: [] };
}

function emptyAlertState(): AlertState {
  return { findings: emptyKind(), intelligence: emptyKind() };
}

function readKind(value: unknown): KindState {
  if (!value || typeof value !== "object") return emptyKind();
  const raw = value as Record<string, unknown>;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    initialized: raw.initialized === true,
    known: typeof raw.known === "number" && Number.isFinite(raw.known) ? raw.known : 0,
    unread: strings(raw.unread),
    viewed: strings(raw.viewed),
  };
}

function cloneKind(kind: KindState): KindState {
  return { ...kind, unread: [...kind.unread], viewed: [...kind.viewed] };
}

function cloneAlertState(state: AlertState): AlertState {
  return { findings: cloneKind(state.findings), intelligence: cloneKind(state.intelligence) };
}

function loadAlertState(taskId: string): AlertState {
  if (typeof window === "undefined") return emptyAlertState();
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + taskId);
    if (!raw) return emptyAlertState();
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed) return emptyAlertState();
    return { findings: readKind(parsed.findings), intelligence: readKind(parsed.intelligence) };
  } catch {
    return emptyAlertState();
  }
}

function saveAlertState(taskId: string, state: AlertState) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_PREFIX + taskId, JSON.stringify(state));
  } catch {
    // Storage can be unavailable (private mode/quota); alerts still work in-memory.
  }
}

function idNumber(id: string): number {
  const n = Number(id);
  return Number.isFinite(n) ? n : 0;
}

function findingID(finding: Finding): string | null {
  const id = findingAlertKey(finding);
  return id === "" ? null : id;
}

export type TaskAlerts = {
  findingsUnread: ReadonlySet<string>;
  intelligenceUnread: ReadonlySet<string>;
  findingsUnreadCount: number;
  intelligenceUnreadCount: number;
  markFindingViewed: (finding: Finding) => void;
  markIntelligenceViewed: (item: TaskIntelligence) => void;
  markAllFindingsViewed: () => void;
  markAllIntelligenceViewed: () => void;
};

export function useTaskAlerts(taskId: string): TaskAlerts {
  const stateRef = React.useRef<AlertState>(emptyAlertState());
  const taskRef = React.useRef(taskId);
  const [state, setState] = React.useState<AlertState>(emptyAlertState());

  const publish = React.useCallback(() => {
    saveAlertState(taskRef.current, stateRef.current);
    setState(cloneAlertState(stateRef.current));
  }, []);

  const markViewed = React.useCallback(
    (kind: AlertKind, id: string) => {
      const current = stateRef.current[kind];
      const unread = current.unread.filter((item) => item !== id);
      const viewed = new Set(current.viewed);
      if (idNumber(id) > current.known) viewed.add(id);
      stateRef.current = {
        ...stateRef.current,
        [kind]: { ...current, unread, viewed: [...viewed] },
      };
      publish();
    },
    [publish],
  );

  // Opening the tab that lists a category counts as reading everything currently
  // in it: clear that category's unread ids in one go.
  const markAllViewed = React.useCallback(
    (kind: AlertKind) => {
      const current = stateRef.current[kind];
      if (current.unread.length === 0) return;
      stateRef.current = {
        ...stateRef.current,
        [kind]: { ...current, unread: [] },
      };
      publish();
    },
    [publish],
  );

  React.useEffect(() => {
    let alive = true;
    let inFlight = false;
    taskRef.current = taskId;
    stateRef.current = loadAlertState(taskId);
    setState(cloneAlertState(stateRef.current));

    const observe = (kind: AlertKind, ids: string[]) => {
      const current = stateRef.current[kind];
      const present = new Set(ids);
      const maxID = ids.reduce((max, id) => Math.max(max, idNumber(id)), 0);
      if (!current.initialized) {
        // First run for this task: existing items are the baseline, so the badge
        // only reports findings/intelligence that arrive from now on.
        stateRef.current = {
          ...stateRef.current,
          [kind]: { initialized: true, known: maxID, unread: [], viewed: [] },
        };
        return;
      }
      const alreadyViewed = new Set(current.viewed);
      const unread = new Set(current.unread);
      for (const id of ids) {
        if (idNumber(id) > current.known && !alreadyViewed.has(id)) unread.add(id);
      }
      for (const id of [...unread]) {
        if (!present.has(id)) unread.delete(id);
      }
      const known = Math.max(current.known, maxID);
      stateRef.current = {
        ...stateRef.current,
        [kind]: {
          initialized: true,
          known,
          unread: [...unread],
          // Viewed ids at or below the new high-water mark have now been accounted for.
          viewed: current.viewed.filter((id) => idNumber(id) > known),
        },
      };
    };

    const load = async () => {
      if (!taskId || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const [findings, intelligence] = await Promise.all([
          api.findings(taskId).catch(() => null),
          api.intelligence("tasks", taskId, new URLSearchParams({ limit: "100" })).catch(() => null),
        ]);
        if (!alive) return;
        let observed = false;
        if (findings) {
          const ids = findings
            .filter((f) => f.task_id === taskId || f.inherited)
            .map(findingID)
            .filter((id): id is string => id !== null);
          observe("findings", ids);
          observed = true;
        }
        if (intelligence) {
          observe(
            "intelligence",
            intelligence.items.map((item) => String(item.id)),
          );
          observed = true;
        }
        if (observed) publish();
      } finally {
        inFlight = false;
      }
    };

    if (taskId) void load();
    const timer = setInterval(() => void load(), POLL_MS);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [taskId, publish]);

  const markFindingViewed = React.useCallback(
    (finding: Finding) => {
      const id = findingID(finding);
      if (id !== null) markViewed("findings", id);
    },
    [markViewed],
  );

  const markIntelligenceViewed = React.useCallback(
    (item: TaskIntelligence) => markViewed("intelligence", String(item.id)),
    [markViewed],
  );
  const markAllFindingsViewed = React.useCallback(() => markAllViewed("findings"), [markAllViewed]);
  const markAllIntelligenceViewed = React.useCallback(() => markAllViewed("intelligence"), [markAllViewed]);

  const findingsUnread = React.useMemo(() => new Set(state.findings.unread), [state.findings.unread]);
  const intelligenceUnread = React.useMemo(() => new Set(state.intelligence.unread), [state.intelligence.unread]);

  return {
    findingsUnread,
    intelligenceUnread,
    findingsUnreadCount: findingsUnread.size,
    intelligenceUnreadCount: intelligenceUnread.size,
    markFindingViewed,
    markIntelligenceViewed,
    markAllFindingsViewed,
    markAllIntelligenceViewed,
  };
}
