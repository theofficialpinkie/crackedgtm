"""Render the Cracked GTM pipeline as a kanban PNG with every deal name.
Usage: python3 crm_board.py data.json out.png
data.json = {"deals":[{"company","stage","mrr","owner","meeting"}], "partners":[{"company","stage"}]}
"""
import json, sys, re, datetime
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch
from matplotlib import font_manager

plt.rcParams["text.parse_math"] = False
for f in ["Inter", "DejaVu Sans"]:
    if any(f in x.name for x in font_manager.fontManager.ttflist):
        plt.rcParams["font.family"] = f; break

STAGES = [("Lead", "#8A94A6"), ("Discovery", "#3B82F6"), ("Demo", "#0EA5E9"), ("Proposal out", "#8B5CF6"),
          ("Negotiating", "#F59E0B"), ("Closed won", "#10B981")]
LATER = ["Stale", "Next quarter", "Closed lost", "Disqualified"]
ACTIVE = {"Lead", "Discovery", "Demo", "Proposal out", "Negotiating"}
PENDING = re.compile(r"^invite pending|hasn't accepted", re.I)
MAXCARDS = 20

def money(v):
    if not v: return ""
    return f"${v/1000:.1f}K".replace(".0K", "K")

def main(src, out):
    d = json.load(open(src))
    deals = d.get("deals", [])
    cols = {s: [] for s, _ in STAGES}
    for x in deals:
        if x.get("stage") in cols: cols[x["stage"]].append(x)
    for s in cols:
        cols[s].sort(key=lambda x: (-(x.get("mrr") or 0), x.get("company", "").lower()))
    rows = min(MAXCARDS, max(len(v) for v in cols.values()) or 1)
    goal = d.get("goal") or {}
    if goal and goal.get("days_left") is None and goal.get("date"):
        goal["days_left"] = max(0, (datetime.date.fromisoformat(goal["date"]) - datetime.date.today()).days)
    if goal and not goal.get("date_label") and goal.get("date"):
        goal["date_label"] = datetime.date.fromisoformat(goal["date"]).strftime("%b %-d")
    gh = 1.0 if goal.get("target_each") else 0.0
    card_h, gap, head = 0.42, 0.08, 1.2 + gh
    H = head + rows * (card_h + gap) + 1.0
    W = len(STAGES) * 2.2 + 0.3
    fig = plt.figure(figsize=(W, H), dpi=110)
    ax = fig.add_axes([0, 0, 1, 1]); ax.set_xlim(0, W); ax.set_ylim(H, 0); ax.axis("off")
    fig.patch.set_facecolor("white")
    open_mrr = sum((x.get("mrr") or 0) for x in deals if x.get("stage") in ACTIVE)
    won = sum((x.get("mrr") or 0) for x in deals if x.get("stage") == "Closed won")
    today = d.get("date") or datetime.date.today().strftime("%b %-d")
    ax.text(0.2, 0.42, f"Cracked GTM pipeline, {today}", fontsize=17, weight="bold", va="center", color="#111827")
    ax.text(W - 0.2, 0.42, f"Open {money(open_mrr)}/mo   ·   Won {money(won)}/mo", fontsize=13,
            ha="right", va="center", color="#374151")
    if gh:
        te, people = goal["target_each"], goal.get("people", 2)
        tt = te * people
        share = min(1, won / tt) if tt else 0
        gap_ = max(0, tt - won); typ = goal.get("typical_deal", 8333)
        away = -(-gap_ // typ) if typ else 0
        ax.text(0.2, 1.0, f"Goal {money(te)}/mo each by {goal.get('date_label','')}  ({goal.get('days_left','?')} days left)",
                fontsize=13, weight="bold", va="center", color="#111827")
        ax.text(W - 0.2, 1.0, f"{int(away)} deals away", fontsize=15, weight="bold", ha="right", va="center", color="#2563EB")
        ax.add_patch(FancyBboxPatch((0.2, 1.25), W - 0.4, 0.14, boxstyle="round,pad=0,rounding_size=0.07", fc="#E5E7EB", ec="none"))
        if share > 0:
            ax.add_patch(FancyBboxPatch((0.2, 1.25), max(0.14, (W - 0.4) * share), 0.14,
                         boxstyle="round,pad=0,rounding_size=0.07", fc="#10B981", ec="none"))
        ax.text(0.2, 1.62, f"Now {money(won / people)}/mo each ({money(won)}/mo won)   ·   {money(gap_)}/mo to go at ~{money(typ)} per deal",
                fontsize=10, va="center", color="#374151")
    for i, (s, colr) in enumerate(STAGES):
        x0 = 0.2 + i * 2.2; w = 2.07; items = cols[s]
        tot = sum((x.get("mrr") or 0) for x in items)
        ax.add_patch(FancyBboxPatch((x0, 0.85 + gh), w, H - 1.4 - gh, boxstyle="round,pad=0,rounding_size=0.08",
                                    fc="#F3F4F6", ec="none"))
        ax.add_patch(FancyBboxPatch((x0, 0.85 + gh), w, 0.07, boxstyle="square,pad=0", fc=colr, ec="none"))
        ax.text(x0 + 0.1, 1.12 + gh, s, fontsize=11, weight="bold", va="center", color="#111827")
        sub = f"{len(items)}" + (f" · {money(tot)}/mo" if tot else "")
        ax.text(x0 + w - 0.1, 1.12 + gh, sub, fontsize=9, ha="right", va="center", color="#6B7280")
        shown = items[:MAXCARDS - 1] if len(items) > MAXCARDS else items
        for j, x in enumerate(shown):
            y = head + 0.2 + j * (card_h + gap)
            pend = bool(PENDING.search(x.get("meeting") or "")) and s in ("Discovery", "Demo")
            ax.add_patch(FancyBboxPatch((x0 + 0.07, y), w - 0.14, card_h,
                         boxstyle="round,pad=0,rounding_size=0.05",
                         fc="#FEF3C7" if pend else "white", ec="#F59E0B" if pend else "#E5E7EB", lw=0.8))
            name = x.get("company", "")
            if len(name) > 16: name = name[:15] + "…"
            ax.text(x0 + 0.15, y + card_h / 2, name, fontsize=9.5, va="center", color="#111827")
            right = money(x.get("mrr")) or ""
            own = (x.get("owner") or "")[:1]
            tag = " ".join(t for t in [right, own] if t)
            if pend: tag = ("invite? " + tag).strip()
            ax.text(x0 + w - 0.15, y + card_h / 2, tag, fontsize=8.5, ha="right", va="center",
                    color="#B45309" if pend else "#6B7280")
        if len(items) > MAXCARDS:
            y = head + 0.2 + (MAXCARDS - 1) * (card_h + gap)
            ax.text(x0 + 0.15, y + card_h / 2, f"+{len(items) - MAXCARDS + 1} more", fontsize=9,
                    va="center", color="#6B7280", style="italic")
    parts = d.get("partners", [])
    from collections import Counter
    lc = Counter(x.get("stage") for x in deals)
    txt = "Later  " + "   ".join(f"{k} {lc.get(k, 0)}" for k in LATER)
    if parts:
        c = Counter(p.get("stage") for p in parts)
        txt += "      Partners  " + "   ".join(f"{k} {v}" for k, v in c.items())
    if True:
        ax.text(0.2, H - 0.22, txt, fontsize=9.5, va="center", color="#6B7280")
    ax.text(W - 0.2, H - 0.22, "P = Priyanka · K = Khaled · yellow = invite not accepted", fontsize=8.5,
            ha="right", va="center", color="#9CA3AF")
    fig.savefig(out, facecolor="white")

if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
