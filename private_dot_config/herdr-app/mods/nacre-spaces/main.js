// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, layout, readTextFile, appHome, checking, settings, layoutOptions } from "herdr";

// mise's TTY_TAB_LABEL / TTY_TAB_COLOR where the space's first terminal is (see place()):
// an unnamed space shows the label as its name, and the color as a disk instead of its letter tile.
function withMise(w, m) {
  if (!m) return w;
  return { ...w, name: !w.named && m.label ? m.label : w.name, envColor: m.color };
}

// TTY_TAB_COLOR: a standard terminal color name (red, bright-blue, gray, ...) from the theme's
// ANSI palette, or a hex color.
const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
// WCAG relative luminance and contrast: a disk under 3:1 against the sidebar (the non-text
// UI minimum) gets a 1px foreground ring, so dark disks on dark themes and light disks on
// light themes stay visible; the rest go without.
function luminance(hex) {
  let h = String(hex).replace("#", "");
  if (h.length <= 4) h = [...h].map(c => c + c).join("");
  const [r, g, b] = [0, 2, 4].map(i => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function lowContrast(color, bg) {
  // Light mode: every palette color reads fine on the light sidebar, so no ring for now.
  if (!settings()?.dark) return false;
  const [a, b] = [luminance(color), luminance(bg)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 3;
}

// The whole leading emoji of a name, skin tones and flags included (Herdr's own rule).
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

// The avatar's label: the space's place, 1-9 (what ctrl-1..9 select), then its name's first letter or emoji;
// with the layout's Space marks option on Letter, always the letter.
function badge(i, name) {
  if (i < 9 && layoutOptions().space_marks !== "letter") return String(i + 1);
  return EMOJI.exec(name)?.[0] ?? [...name][0]?.toUpperCase() ?? "?";
}

// The avatar letter: dark on light fills (yellow, pale cyan, white), white on the rest.
function letterOn(fill) {
  return luminance(fill) > 0.4 ? "#1b1f24a6" : "#ffffffbf"; // ~65% / ~75%: blends into the fill
}

function tabColor(raw, t) {
  if (!raw) return null;
  if (/^#[0-9a-f]{3,8}$/i.test(raw)) return raw;
  let n = raw.toLowerCase().replace(/[\s_-]/g, "");
  if (n === "gray" || n === "grey") n = "brightblack";
  const bright = n.startsWith("bright");
  const i = ANSI.indexOf(bright ? n.slice(6) : n);
  return i < 0 ? null : t[`ansi${i + (bright ? 8 : 0)}`];
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's stages, the same in every Nacre sidebar mod (nacre-chrome, nacre-spaces, nacre-agents, t3-inbox),
// by the sidebar's width in layout px: Full (>= FULL) everything; Medium (COMPACT..FULL) no secondary labels
// (the header's "Herdr", the Inbox's state words); Compact (RAIL..COMPACT) one line a row, no times, branch
// lines or header icons; Rail (< RAIL) icons, disks and counts only.
const RAIL = 90, COMPACT = 200, FULL = 240; // RAIL: only the collapsed widths (76 on macOS, 44 elsewhere)
// The rail goes by the width, not a flag: dragging the sidebar's edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < RAIL; // the saved size
// The width as drawn now: the block's measured size, which follows a drag of the sidebar's edge frame by frame
// (layout()'s px is the saved size and catches up only later); before the first measure, the layout's.
// Every block in the sidebar is as wide as the sidebar. `measure(el)` goes on the mod's root.
function liveWidth(view) { return view.measuredW ?? find(layout(), "sidebar")?.size?.px ?? Infinity; }
function measure(view, el) {
  return el.on_size_change((size, cx) => {
    const w = size.width / (Number(settings()?.zoom) || 1);
    if (Math.round(w) === Math.round(view.measuredW ?? -1)) return;
    view.measuredW = w;
    cx.notify();
  });
}


// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
// Shrinking (the stages above): under Compact the branch line and the repo tail go, and a name that doesn't fit
// becomes its number; on the rail, disk + number.
const DETAIL = COMPACT; // two-line rows down to here
// Two lines (name 17px tall, branch 13px, touching) with 7px above and below; one line under the detail stage.
const rowHeight = ({ tree }, W) => W >= DETAIL ? (tree ? 42 : 44) : (tree ? 28 : 30);
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

export default class Spaces extends View {
  init(_props, cx) {
    // Local: each worktree's pull request (`gh pr view <branch>`), by worktree top; see refreshPRs.
    this.prs = {};
    if (!checking()) {
      cx.timer.after(4000, (cx) => this.refreshPRs(cx));
      cx.timer.every(120000, (cx) => this.refreshPRs(cx));
    }
    this.mise = {}; // where() -> { label, color } from `mise env --json`, null: none
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.scroll = ScrollHandle.new(); // the list's position: the active space is brought into view through it
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = [];
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try { this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]")); } catch { this.folded = new Set(); }
    if (checking()) return;
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => { if (window()?.visible) this.refreshMachines(cx); });
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(250, (cx) => { if (window()?.visible) this.checkNew(cx); });
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.mise[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window()?.active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) {
          this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
          this.machinesLoaded = true;
          // Paired again elsewhere meanwhile: nothing left to repair.
          let repaired = false;
          for (const m of this.machines) {
            if (m.state !== "connected" || !this.reconnecting[m.name] || this.reconnecting[m.name].busy) continue;
            delete this.reconnecting[m.name];
            repaired = true;
          }
          if (repaired) localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
      } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    await Promise.all([this.checkGit(key, cx), this.checkMise(key)]);
  }

  // The place's mise env (its mise.toml files, trusted ones only); keeps the last answer on failure.
  // Each worktree space's PR, every 2 minutes: state, CI, and when GitHub last had news worth a settled task's
  // attention. What counts as news is mods/task/config.json's prReturn: "changes" (changes requested, failing
  // checks), "comments" (those and any review or comment), or "off".
  refreshPRs(cx) {
    if (this.prBusy) return;
    const wt = Object.values(this.git).filter((g) => g?.linked && g.top && g.branch && g.branch !== "(detached)");
    if (!wt.length) return;
    this.prBusy = true;
    cx.spawn(async (cx) => {
      let mode = "changes";
      try { mode = JSON.parse((await readTextFile(`${appHome()}/mods/task/config.json`)) ?? "{}").prReturn ?? "changes"; } catch {}
      const max = (xs) => xs.filter(Boolean).reduce((m, x) => Math.max(m, Date.parse(x) || 0), 0);
      for (const g of wt) {
        try {
          const r = await exec("gh", ["pr", "view", g.branch, "--json", "number,url,state,isDraft,reviewDecision,statusCheckRollup,reviews,comments"], { cwd: g.top, timeout: 30000 });
          if (r.code !== 0) { this.prs[g.top] = null; continue; } // no PR for this branch
          const pr = JSON.parse(r.stdout);
          const checks = pr.statusCheckRollup ?? [];
          const failed = checks.filter((c) => ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "ERROR"].includes(c.conclusion ?? c.state));
          const pending = checks.some((c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING");
          const reviews = (pr.reviews ?? []).filter((v) => v.state !== "PENDING");
          const changesAt = max(reviews.filter((v) => v.state === "CHANGES_REQUESTED").map((v) => v.submittedAt));
          const failAt = max(failed.map((c) => c.completedAt));
          const talkAt = max([...reviews.map((v) => v.submittedAt), ...(pr.comments ?? []).map((c) => c.createdAt)]);
          this.prs[g.top] = {
            number: pr.number, url: pr.url, draft: pr.isDraft,
            state: pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open",
            decision: pr.reviewDecision ?? null,
            checks: !checks.length ? null : failed.length ? "fail" : pending ? "pending" : "pass",
            newsAt: mode === "off" ? 0 : mode === "comments" ? Math.max(changesAt, failAt, talkAt) : Math.max(changesAt, failAt),
          };
        } catch { /* gh missing or offline: keep what we had */ }
      }
      this.prBusy = false;
      cx.notify();
    });
  }

  async checkMise(key) {
    const [on, cwd] = JSON.parse(key);
    try {
      const r = await exec("mise", ["env", "--json"], { cwd, on, timeout: 10000 });
      if (r.code !== 0) return;
      const env = JSON.parse(r.stdout);
      const label = env.TTY_TAB_LABEL || null, color = env.TTY_TAB_COLOR || null;
      this.mise[key] = label || color ? { label, color } : null;
    } catch {}
  }

  async checkGit(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git`, top };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => machines().some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = this.ps = panes(); // read once a render: each read copies every pane
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w: withMise(w, this.mise[where(w, ps)]), i, g: this.git[where(w, ps)] ?? null }));
    // Every space's disk and name as shown here, for other mods (Inbox, New task) to draw the same:
    // shared "space.disks" = { id: { color, ring, name } }.
    const t = theme(), disks = {};
    for (const { w } of list) { const color = this.diskColor(w, t); disks[w.id] = { color, ring: lowContrast(color, t.chrome), name: w.name }; }
    if (JSON.stringify(disks) !== JSON.stringify(shared("space.disks") ?? null)) setShared("space.disks", disks);
    // And its git facts: shared "space.git" = { id: { top, linked, branch, root } }, for the task dialog and the Inbox;
    // `root` is the space of the repo's main checkout a worktree space nests under (else its own id).
    const facts = {}, roots = {};
    for (const { w, g } of list) if (g && !g.linked) roots[g.repo] ??= w.id;
    for (const { w, g } of list) if (g) facts[w.id] = { top: g.top ?? null, linked: Boolean(g.linked), branch: g.branch ?? null, root: (g.linked && roots[g.repo]) || w.id };
    if (JSON.stringify(facts) !== JSON.stringify(shared("space.git") ?? null)) setShared("space.git", facts);
    // And each worktree space's PR: shared "space.pr" = { id: { number, url, state, checks, decision, newsAt } }.
    const prs = {};
    for (const { w, g } of list) if (g?.linked && this.prs[g.top]) prs[w.id] = this.prs[g.top];
    if (JSON.stringify(prs) !== JSON.stringify(shared("space.pr") ?? null)) setShared("space.pr", prs);
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    // Local: where in its repo a space is (ios/ for iOS); a worktree nests under the checkout's space at the same
    // place, else under the repo's first space.
    const sub = (r) => { const at = place(r.w, ps) || "", top = r.g?.top ?? ""; return at.startsWith(top) ? at.slice(top.length).replace(/^\/+/, "") : ""; };
    const heads = list.filter((r) => r.g && !r.g.linked);
    const owner = (k) => (heads.find((r) => r.g.repo === k.g.repo && sub(r) === sub(k)) ?? heads.find((r) => r.g.repo === k.g.repo))?.w.id;
    const out = [];
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked) continue;
      const kids = list.filter((k) => nested(k) && owner(k) === r.w.id);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed) {
    const rows = this.ordered();
    const draw = (r) => (collapsed ? this.compact(r, t) : this.row(r, t));
    // Where the active space's row lands among the children this returns: the list scrolls by its direct
    // children, and machine headers, login notes and loading rows count too.
    this.activeAt = -1;
    let before = 0;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) {
      if (loading(null) && !rows.length) return [loadingRow(null)];
      this.activeAt = rows.findIndex(r => r.w.active);
      return rows.map(draw);
    }
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().text_size(12).text_color(t.dim)
        .when(collapsed, el => el.mt(4).w(RAIL_CELL).justify_center().rounded(6).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .when(!collapsed, el => el.child(icon))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).gap(7).items_center().rounded(7)
        .text_size(12).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, el => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New space on ${m ?? "this computer"}`)
          .child(h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center()
            .child(svg("mods/workspace-chrome/plus.svg").size(10))))
        .when(!collapsed, el => el.child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there"));
      if (!collapsed && rebuilt) { before += 1; return [head]; }
      const cell = collapsed ? railCell : (el) => el;
      const guidance = !collapsed && login ? [v_flex().px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
          .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
            .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
            .child(this.copiedLogin === login ? "Copied" : "Copy")))] : [];
      const items = [cell(head), ...guidance, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : cell(empty)])];
      const first = folded ? -1 : mine.findIndex(r => r.w.active);
      if (first >= 0) this.activeAt = before + 1 + guidance.length + first;
      before += items.length;
      return items;
    });
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  // Show the current directory beside the space name only away from the Git root.
  gitTail(g, tree, name, t, dir) {
    const where = dir || "";
    return h_flex()
      .flex_none()
      .min_w(0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(12)
      .text_color(t.dim)
      .when(Boolean(g.linked), (el) => el.child(svg("mods/nacre-spaces/git-fork.svg").size(12).flex_none().text_color(t.dim)))
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree }, t) {
    const on = w.active;
    const W = liveWidth(this), detail = W >= DETAIL;
    const cwd = place(w, this.ps) ?? "";
    const normalized = (path) => path.replace(/\\/g, "/").replace(/\/+$/, "");
    const dir = g?.top && normalized(cwd) === normalized(g.top) ? "" : base(cwd);
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }, W))
      .flex_none()
      .justify_center()
      .rounded(8)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        if (this.pressed === null) return;
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .w_full()
          .gap(9)
          .items_center()
          // Round avatar with the space's number (ctrl-1..9), filled with the space's mise color, at every width;
          // a worktree's (nested under its repo's) a size smaller, as on the rail: 14px, the number at 8.5px.
          .when(Boolean(tree), el => el.pl(22))
          .child(this.ringed(w, t, h_flex().size(18).flex_none().items_center().justify_center()
            .child(h_flex().size(tree ? 14 : 18).flex_none().rounded(tree ? 7 : 9).bg(this.diskColor(w, t)).items_center().justify_center()
              .text_size(tree ? 8.5 : 10.5).font_semibold().text_color(letterOn(this.diskColor(w, t))).child(badge(i, w.name))), tree ? 20 : 24))
          .child(v_flex().flex_1().min_w(0).overflow_hidden()
            .child(h_flex().w_full().gap(8).items_center()
              .child(div().flex_initial().min_w(SIDE_MIN).truncate().line_height("17px").font_medium().text_color(t.foreground).child(w.name))
              .child(div().flex_1())
              .when(detail, el => el.child(this.gitTail(g ?? {}, tree, w.name, t, dir))))
            .when(detail && Boolean(g), el => el.child(div().truncate().text_size(11).line_height("13px").text_color(t.dim).child(g.branch ?? "detached")))),
      );
  }

  // An 18px disk cell, ringed (`ring` px across, centred on it) in the space's state colour when something in it
  // needs you: blocked, or done while you weren't looking. Drawn over the row, so the row doesn't move.
  ringed(w, t, cell, ring) {
    if (w.status !== "blocked" && w.status !== "done") return cell;
    const at = (18 - ring) / 2;
    return cell.relative().child(div().absolute().top(at).left(at).size(ring).rounded(ring / 2).border(2).border_color(tone(t, w.status)));
  }

  // The space's disk: its mise color, else its avatar's; ringed when it would vanish into the sidebar.
  diskColor(w, t) {
    const mark = (shared("space.colors") ?? {})[w.id] ?? "ansi6";
    return tabColor(w.envColor, t) ?? (mark.startsWith("#") ? mark : (MARK[mark] ?? t[mark]));
  }

  disk(w, t) {
    const color = this.diskColor(w, t);
    return div().size(7).flex_none().rounded(3.5).when(lowContrast(color, t.chrome), d => d.border(1).border_color(t.foreground)).bg(color);
  }

  // A rail cell: the space's numbered disk, as the wide rows draw it; ringed in its state's colour when something
  // in it needs you (blocked, or done while you weren't looking). The name is the tooltip.
  compact({ w, i, tree }, t) {
    const color = this.diskColor(w, t), loud = w.status === "blocked" || w.status === "done";
    // A worktree (nested under its repo's space) is a size smaller: a 14px disk in a 20px ring, the number at 8.5px.
    const d = tree ? 14 : 18, r = tree ? 20 : 24;
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .w(RAIL_CELL)
      .h(28)
      .items_center()
      .justify_center()
      .rounded(7)
      .tooltip(w.name)
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", () => this.menu(w))
      .child(h_flex().size(r).flex_none().rounded(r / 2).items_center().justify_center()
        .border(2).border_color(loud ? tone(t, w.status) : "#00000000")
        .child(h_flex().size(d).flex_none().rounded(d / 2).bg(color).items_center().justify_center()
          .text_size(tree ? 8.5 : 10.5).font_semibold().text_color(letterOn(color)).child(badge(i, w.name)))));
  }


  render() {
    const t = theme();
    const collapsed = liveWidth(this) < RAIL;
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    // Forget a gone space's color only when every machine's spaces are known: an absent one can be on a
    // machine that is away or still loading.
    const ms = machines(), stored = shared("space.colors") ?? {};
    const settled = sp.length > 0 && this.machinesLoaded && ms.length > 0 && ms.every(m => m.layout === "ready")
      && this.machines.every(m => m.state === "connected" && ms.some(k => k.name === m.name));
    const kept = Object.fromEntries(Object.entries(stored).filter(([id]) => !settled || ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(stored).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    const list = this.grouped(t, collapsed);
    // Bring the active space into view when it, or its place in the list, changes; a row already in view stays put.
    const active = sp.find(p => p.active)?.id;
    if (active !== this.revealed || this.activeAt !== this.revealedAt) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return measure(this, v_flex().id("spaces-root"))
      // A drag let go outside the list ends here.
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button === "left" || this.pressed === null) return;
        this.pressed = this.over = null;
        cx.notify();
      })
      .size_full().min_h(0).bg(t.chrome).text_size(14)
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().text_size(12).font_medium().text_color(t.dim)
        .when(collapsed, el => el.pl(0).pr(0).justify_center())
        .when(!collapsed, el => el.child("Spaces"))
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("space.new")).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      // No scrollbar, as the Agents and Inbox lists: a mod's bar can't be drawn like the terminals', so none.
      .child(v_flex().relative().flex_1().min_h(0)
        .child(v_flex().id("spaces-list").size_full().px(collapsed ? 0 : 8).pb(14).overflow_y_scroll().track_scroll(this.scroll)
          // A block above (another mod's) growing, or the window resizing, shrinks this list and can push the active space out.
          .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
          .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
          .children(list)));
  }
}
