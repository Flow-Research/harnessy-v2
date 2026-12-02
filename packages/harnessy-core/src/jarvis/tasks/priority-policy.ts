export const priorityPolicy = {
	waitingDecisionInMine: true,
	candidateState: "review",
	batchConfirmation: "preview-hash",
	manualConfirmation: "page-session",
	scopeResetDays: 7,
	reopenedLastOnTie: true,
} as const;

/** The identity of the scoring rules. A snapshot ID binds it. */
export const PRIORITY_POLICY_VERSION = "eisenhower-v3/r4";
