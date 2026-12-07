// Reads installed source artifacts. No service transport or command is invoked here.
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

function plan(request) {
	const core = path.join(request.release, "node_modules/@harnessy/core");
	const load = createRequire(path.join(core, "package.json"));
	const { extractBriefTasks } = load("./dist/read-model/followups.js");
	const { candidatesFromExtracted } = load("./dist/jarvis/tasks/ingest.js");
	const { readFathomNoteForCapture } = load("./dist/jarvis/fathom/host.js");
	const { meetingFollowupPlan, isFathomNoteFingerprint } = load("./dist/jarvis/tasks/meeting-followups.js");
	const { resolveMeetingOwnerNames } = load("./dist/jarvis/tasks/capture.js");
	const { parseTasksStore } = load("./dist/jarvis/tasks/store.js");
	const required = [extractBriefTasks, candidatesFromExtracted, readFathomNoteForCapture,
		meetingFollowupPlan, isFathomNoteFingerprint, resolveMeetingOwnerNames, parseTasksStore];
	if (required.some((fn) => typeof fn !== "function")) throw Error("missing planner export");
	if (!parseTasksStore(JSON.parse(fs.readFileSync(request.store, "utf8")))) throw Error("invalid store");
	const config = load("yaml").parse(fs.readFileSync(request.jarvis, "utf8")).fathom ?? {};
	const names = resolveMeetingOwnerNames({ explicit: request.testOwners, configured: config.owner_names, syncConfigFile: request.sync });
	const nextSteps = config.next_steps ?? true;
	if (typeof nextSteps !== "boolean" || !Array.isArray(config.known_names ?? [])) throw Error("invalid settings");
	const notes = request.notes.map((file) => {
		const note = readFathomNoteForCapture(file, { knownNames: config.known_names });
		if (!note || !isFathomNoteFingerprint(note.fingerprint)) return { file, ineligible: true };
		const options = { ...names, nextSteps };
		const batch = meetingFollowupPlan(note, options).batch;
		return { file, fingerprint: note.fingerprint, items: batch.items.map(({ id, fingerprint }) => ({ id, fingerprint })) };
	});
	const briefs = request.briefs.map((file) => {
		if (fs.statSync(file).size > 256 * 1024) return { file, invalid: true };
		const extracted = extractBriefTasks(fs.readFileSync(file, "utf8"));
		return { file, items: candidatesFromExtracted("brief", extracted, "brief").map(({ fingerprint }) => fingerprint) };
	});
	return { notes, briefs, nextSteps, owners: names.ownerNames };
}

try {
	process.stdout.write(JSON.stringify(plan(JSON.parse(fs.readFileSync(0, "utf8")))));
} catch {
	process.stderr.write("Installed planner or source input unavailable.\n");
	process.exitCode = 1;
}
