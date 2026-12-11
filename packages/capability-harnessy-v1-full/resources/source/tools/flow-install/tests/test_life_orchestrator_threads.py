from __future__ import annotations

import datetime
import importlib.util
import json
import uuid
from importlib.machinery import SourceFileLoader
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parents[1] / "skills" / "life-orchestrator" / "scripts"

REGISTRY = """\
# comment line
version: 1
threads:
  - slug: metals
    name: Metals partnership
    rank: 1
    state: active
    status: metals/status.md
    keywords: [ore, supplier register]
  - slug: funding
    name: "Funding: bid and site"
    rank: 2
    state: active
    status: funding/status.md
    keywords: [tender, donation]
  - slug: travel
    name: Travel
    rank: 3
    state: watch
    status: travel/status.md
    keywords: [visa]
  - slug: old
    name: Old work
    rank: 4
    state: dormant
    status: old/status.md
"""

STATUS = """\
# Metals partnership

State: at risk (no terms agreed)
Updated: 2026-12-10
Changed: 8 Dec: the operations lead will fill the supplier register.
Next (Julian): 1) Call the partner. 2) Revise the website.
Waiting on: Partner: first documents by 13 Dec.
Dates: 13 Dec · 20 Dec

## Detail

State: this line is below the first heading and is not part of the block.
"""


def load(name: str, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("FLOW_PROJECT_ROOT", str(tmp_path))
    monkeypatch.setenv("FLOW_USER", "tester")
    monkeypatch.setenv("AGENTS_LIFE_DIR", str(tmp_path / ".agents" / "life"))
    monkeypatch.setenv("JARVIS_WIKIS_DIR", str(tmp_path / ".jarvis" / "wikis"))
    monkeypatch.setenv("HARNESSY_TASKS_OWNER_NAMES", "Tester")
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    loader = SourceFileLoader(f"{name.replace('-', '_')}_{uuid.uuid4().hex}", str(SCRIPTS / name))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def private(tmp_path: Path) -> Path:
    return tmp_path / ".jarvis" / "context" / "private" / "tester"


def task(title: str, project, owner=None, kind="task", due=None, source="meeting"):
    return {
        "id": title,
        "title": title,
        "status": "todo",
        "owner": owner,
        "project": project,
        "kind": kind,
        "due": due,
        "dueAuthority": "human" if due else None,
        "sourceKind": source,
        "createdAt": "2026-12-08T10:00:00Z",
    }


def packets(tmp_path, monkeypatch, tasks, meetings):
    collect_state = load("collect-state", tmp_path, monkeypatch)
    write(private(tmp_path) / "threads.yaml", REGISTRY)
    write(private(tmp_path) / "metals" / "status.md", STATUS)
    write(private(tmp_path) / "funding" / "status.md", "# Funding\n\nOld free text with no block.\n")
    return collect_state.collect_threads(tasks, meetings, today=datetime.date(2026, 12, 10))


def test_registry_parser_reads_scalars_quotes_lists_and_rank_order(tmp_path, monkeypatch) -> None:
    collect_state = load("collect-state", tmp_path, monkeypatch)

    threads = collect_state.parse_threads_registry(REGISTRY)

    assert [t["slug"] for t in threads] == ["metals", "funding", "travel", "old"]
    assert threads[1]["name"] == "Funding: bid and site"
    assert threads[0]["keywords"] == ["ore", "supplier register"]
    assert threads[0]["rank"] == 1


def test_status_block_stops_at_the_first_section_heading(tmp_path, monkeypatch) -> None:
    collect_state = load("collect-state", tmp_path, monkeypatch)

    block = collect_state.parse_status_block(STATUS)

    assert block["state"] == "at risk (no terms agreed)"
    assert block["updated"] == "2026-12-10"
    assert block["next"].startswith("1) Call the partner")
    assert block["waiting_on"] == "Partner: first documents by 13 Dec."
    assert block["dates"] == "13 Dec · 20 Dec"


def test_no_registry_keeps_the_older_brief_format(tmp_path, monkeypatch) -> None:
    collect_state = load("collect-state", tmp_path, monkeypatch)

    assert collect_state.collect_threads([], []) is None


def test_packets_split_own_and_waiting_tasks_and_skip_dormant_threads(tmp_path, monkeypatch) -> None:
    tasks = [
        task("Call the partner", "metals", owner="Tester", due="2026-12-13"),
        task("Push the shared change", "metals", owner="Tester & Ada", kind="followup"),
        task("Send first documents", "metals", owner="Ada", kind="followup", due="2026-12-08"),
        task("Own item with no owner", "metals"),
        task("Paragraph from an old brief", None, source="brief"),
        task("Legacy item", "flow", owner="Ada", kind="followup"),
    ]

    result = packets(tmp_path, monkeypatch, tasks, [])

    by_slug = {p["slug"]: p for p in result["threads"]}
    assert set(by_slug) == {"metals", "funding", "travel"}
    metals = by_slug["metals"]
    assert [t["title"] for t in metals["own_tasks"]] == [
        "Call the partner",
        "Push the shared change",
        "Own item with no owner",
    ]
    assert [t["title"] for t in metals["waiting_tasks"]] == ["Send first documents"]
    assert metals["overdue_waiting_count"] == 1
    assert metals["status_block_missing"] is False
    assert by_slug["funding"]["status_block_missing"] is True
    assert result["unassigned"]["task_count"] == 2
    assert result["unassigned"]["brief_paragraph_count"] == 1


def test_meetings_match_by_keyword_inside_the_window_and_empty_notes_are_skipped(tmp_path, monkeypatch) -> None:
    meetings = [
        {"date": "2026-12-09", "title": "Supplier register call", "path": "a.md", "summary": "The partner will share the ore supply figures next week.", "action_items": []},
        {"date": "2026-12-09", "title": "Weekly sync", "path": "b.md", "summary": "", "action_items": []},
        {"date": "2026-12-09", "title": "Hallway chat", "path": "c.md", "summary": "A long enough summary that names no thread keyword at all.", "action_items": []},
        {"date": "2026-12-01", "title": "Old tender call", "path": "d.md", "summary": "tender", "action_items": []},
    ]

    result = packets(tmp_path, monkeypatch, [], meetings)

    by_slug = {p["slug"]: p for p in result["threads"]}
    assert [m["title"] for m in by_slug["metals"]["meetings"]] == ["Supplier register call"]
    assert by_slug["funding"]["meetings"] == []
    assert [m["title"] for m in result["unassigned"]["meetings"]] == ["Hallway chat"]


def test_recent_decisions_reads_the_end_of_the_log(tmp_path, monkeypatch) -> None:
    collect_state = load("collect-state", tmp_path, monkeypatch)
    old = "---\ncreated_at: 2026-04-01\n---\n" + ("old entry text. " * 400)
    write(private(tmp_path) / "decisions.md", old + "\n---\ncreated_at: 2026-12-10\n---\nNewest decision text. " + "detail " * 80)

    recent = collect_state.collect_recent_decisions()

    assert "Newest decision text." in recent
    assert "2026-04-01" not in recent


def thread_state(tmp_path, monkeypatch):
    tasks = [
        task("Call the partner", "metals", owner="Tester", due="2026-12-13"),
        task("Send first documents", "metals", owner="Ada", kind="followup", due="2026-12-08"),
        task("Paragraph from an old brief", None, source="brief"),
    ]
    meetings = [
        {"date": "2026-12-09", "title": "Supplier register call", "path": "a.md", "summary": "The partner will share the ore supply figures next week.", "action_items": []},
    ]
    return {"threads": packets(tmp_path, monkeypatch, tasks, meetings), "priorities": {"raw": "# Priorities"}}


def test_thread_prompt_sends_packets_and_not_the_whole_task_list(tmp_path, monkeypatch) -> None:
    state = thread_state(tmp_path, monkeypatch)
    state["tracked_tasks"] = [task(f"Unrelated stored task {n}", None) for n in range(50)]
    daily_brief = load("daily-brief", tmp_path, monkeypatch)

    prompt = daily_brief.build_prompt(state, datetime.date(2026, 12, 10))

    assert "### <slug>" in prompt
    assert "## Decisions for you" in prompt
    assert "Unrelated stored task 7" not in prompt
    assert '"slug": "metals"' in prompt
    assert "Decisions and Actions for You" not in prompt


def test_assembly_prints_task_lines_from_the_store_and_keeps_every_active_thread(tmp_path, monkeypatch) -> None:
    state = thread_state(tmp_path, monkeypatch)
    daily_brief = load("daily-brief", tmp_path, monkeypatch)
    model = """\
## Today
- **Metals partnership:** Call the partner (13 Dec)

## Decisions for you
- None recorded.

## Threads
### metals
- Headline: Nothing is signed and the split
  is open.
- Changed: 9 Dec: the call named an operations lead
  for the supplier register.
- Changed: 9 Dec: the website draft is approved.
- Gap or risk: None recorded.
- You: a task line that the model must not write.

## Proposed new tasks
- [metals] Secure the domain · Tester · no date
- [metals] Two
- [metals] Three
- [metals] Four
- [metals] Five
- [metals] Six

## Worth Reading
- [A](https://example.com/a): reason.
"""

    brief = daily_brief.assemble_thread_brief(model, state, datetime.date(2026, 12, 10))

    assert "### Metals partnership · at risk · next date 13 Dec" in brief
    block = brief.split("### Metals partnership · at risk · next date 13 Dec")[1].split("## Other threads")[0]
    assert block.strip().splitlines()[0] == "Nothing is signed and the split is open."
    assert "**Changed**\n\n- 9 Dec: the call named an operations lead for the supplier register.\n- 9 Dec: the website draft is approved.\n" in block
    assert "**You**\n\n- Call the partner · due 13 Dec\n- Revise the website\n- _1 open in the task store_\n" in block
    assert "**Waiting on**\n\n- Partner: first documents by 13 Dec\n- _Late in the task store (1): Ada_\n" in block
    assert "**Dates**\n\n- 13 Dec\n- 20 Dec\n" in block
    assert "a task line that the model must not write" not in brief
    assert "**Watch:**" not in brief
    assert "## Decisions for you" not in brief
    # a thread with no news is one line, and is never dropped
    assert "### Funding: bid and site" not in brief
    assert "- **Funding: bid and site** · its status file has no status block" in brief
    assert "- **Travel** · its status file has no status block" in brief
    assert "- 1 open items have no thread. See the Tasks page." in brief
    assert "- [metals] Three" in brief and "- [metals] Four" not in brief
    assert brief.rstrip().endswith("- [A](https://example.com/a): reason.")


def test_a_thread_without_news_is_one_line_and_a_near_date_brings_it_back(tmp_path, monkeypatch) -> None:
    state = thread_state(tmp_path, monkeypatch)
    daily_brief = load("daily-brief", tmp_path, monkeypatch)
    metals = state["threads"]["threads"][0]
    metals["meetings"] = []
    metals["own_tasks"] = []
    metals["status_block"]["updated"] = "2026-12-01"

    far = daily_brief.assemble_thread_brief("", state, datetime.date(2026, 12, 5))
    near = daily_brief.assemble_thread_brief("", state, datetime.date(2026, 12, 11))

    assert "- **Metals partnership** · at risk · next date 13 Dec · no change since 1 Dec" in far
    assert "## Threads with news" not in far
    assert "### Metals partnership · at risk · next date 13 Dec" in near
    assert "**You**\n\n- Call the partner" in near
    # with no model text, the status file's own Changed line is split into facts
    assert "**Changed**\n\n- " in near


def test_assembled_brief_has_no_section_that_the_task_ingest_reads(tmp_path, monkeypatch) -> None:
    state = thread_state(tmp_path, monkeypatch)
    daily_brief = load("daily-brief", tmp_path, monkeypatch)

    brief = daily_brief.assemble_thread_brief("", state, datetime.date(2026, 12, 10))

    headings = [line[3:].strip().lower() for line in brief.splitlines() if line.startswith("## ")]
    assert "decisions and actions for you" not in headings
    assert "delegated or waiting" not in headings
    assert headings[0] == "today"
    assert "### Metals partnership" in brief
    assert len(brief.split()) < 160


def test_state_without_threads_uses_the_older_prompt(tmp_path, monkeypatch) -> None:
    daily_brief = load("daily-brief", tmp_path, monkeypatch)

    prompt = daily_brief.build_prompt({"priorities": {"raw": "# Priorities"}}, datetime.date(2026, 12, 10))

    assert "Decisions and Actions for You" in prompt
    assert json.dumps("threads") not in prompt.split("<state>")[0]


def test_status_lines_are_split_into_short_separate_entries(tmp_path, monkeypatch) -> None:
    daily_brief = load("daily-brief", tmp_path, monkeypatch)
    today = datetime.date(2026, 12, 12)

    assert daily_brief._actions("1) Brief the lawyers. 2) Fill the tabs, then send the sheet. 3) Decide on the trip.") == [
        "Brief the lawyers", "Fill the tabs, then send the sheet", "Decide on the trip",
    ]
    assert daily_brief._facts("11 Dec call: the company is new; Julian asks his lawyers. Trip set for 21 to 25 Dec. Calls every Monday.", 3) == [
        "11 Dec call: the company is new", "Julian asks his lawyers.", "Trip set for 21 to 25 Dec.",
    ]
    assert daily_brief._waiting_entries("Abba Abubakar: trip costs (due 12 Dec); more suppliers. Aisha: the three buyers; her answer on the domain.") == [
        "Abba Abubakar: trip costs (due 12 Dec); more suppliers", "Aisha: the three buyers; her answer on the domain",
    ]
    # a passed date is dropped; an entry with no date (a weekly call) stays
    assert daily_brief._coming_dates("9 Dec (call) · 12 Dec (trip costs) · Mondays 12:00 (sync) · 20 Dec (checklist) · 22 Jan 2027 (end)", today, 3) == [
        "12 Dec (trip costs)", "Mondays 12:00 (sync)", "20 Dec (checklist)",
    ]
    lines = daily_brief._model_thread_lines("- Headline: One.\n- Changed: A\n  more.\n- Changed: B.\n- Gap or risk: 9 Dec call: no result.\n")
    assert lines == {"headline": "One.", "changed": ["A more.", "B."], "gap": "9 Dec call: no result."}

    # "nobody" and "none fixed" are not entries, and a long action ends at a whole sentence
    assert daily_brief._waiting_entries("nobody. Open branches: the recovery job.") == ["Open branches: the recovery job"]
    assert daily_brief._coming_dates("none fixed", today, 3) == []
    long_action = "Decide who holds the shares, the pre-raise costs and the round size. Also: " + "call the engineer about the layer; " * 8
    assert daily_brief._clip_whole(long_action, 200) == "Decide who holds the shares, the pre-raise costs and the round size."
    assert daily_brief._clip_whole("Short action", 200) == "Short action"


def test_a_confirmed_task_takes_one_action_slot_and_the_hidden_count_is_exact(tmp_path, monkeypatch) -> None:
    daily_brief = load("daily-brief", tmp_path, monkeypatch)
    today = datetime.date(2026, 12, 12)
    long_title = "Agree the terms documents with the partner " + "and the lawyers " * 9
    packet = {
        "status_block": {"next": f"1) {long_title}. 2) Second. 3) Third. 4) Fourth."},
        "own_tasks": [{"title": long_title[:160], "due": "2026-12-13", "dueConfirmed": True}],
        "own_task_count": 1,
    }
    block = "\n".join(daily_brief._thread_block(packet, {}, "**Metals** · at risk", today))
    # the long action is the stored task: it is shown once, with its date
    assert block.count("Agree the terms documents") == 1
    assert "- Second\n- Third\n- _1 more in the status file; 1 open in the task store_" in block

    packet["own_tasks"] = [{"title": "Unrelated task", "due": "2026-12-13", "dueConfirmed": True}]
    packet["status_block"]["next"] = "1) First. 2) Second. 3) Third."
    block = "\n".join(daily_brief._thread_block(packet, {}, "**Metals** · at risk", today))
    assert "- Unrelated task · due 13 Dec\n- First\n- Second\n- _1 more in the status file; 1 open in the task store_" in block


def test_a_leap_day_in_the_dates_line_does_not_stop_the_brief(tmp_path, monkeypatch) -> None:
    daily_brief = load("daily-brief", tmp_path, monkeypatch)
    today = datetime.date(2024, 12, 12)
    assert daily_brief._nearest_date("29 Feb", today) is None
    assert daily_brief._coming_dates("15 Dec (target) · 29 Feb (old)", today, 3) == ["15 Dec (target)"]
