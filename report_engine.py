#!/usr/bin/env python3
"""
Computes 5 IEA energy-efficiency metrics from a 7-day grid backtest,
sends them to Google Gemini for analysis, and renders a PDF report.

Metrics (from IEA EDNA "Energy Efficiency Metrics for Data Centres"):
  1. PUE  (Power Usage Effectiveness)   – IEA 4.2.1
  2. Grid Utilization                   – IEA 4.3.6
  3. Idle Coefficient                   – IEA 4.2.6
  4. Energy Intensity                   – IEA 4.4.2
  5. Capacity Headroom                  – IEA 5.2.2.2
"""

import json
import math
import os
import time as _time
from io import BytesIO
from pathlib import Path

import google.generativeai as genai
from fpdf import FPDF

# ── Load .env ────────────────────────────────────────────────────────────
for _env_candidate in [Path(__file__).with_name(".env"), Path(__file__).parent.parent / ".env"]:
    if _env_candidate.exists():
        for _line in _env_candidate.read_text().splitlines():
            if "=" in _line:
                _k, _v = _line.split("=", 1)
                os.environ.setdefault(_k.strip(), _v.strip())
        break

GEMINI_KEY = os.environ.get("GOOGLE_GEMINI", "")
if GEMINI_KEY:
    genai.configure(api_key=GEMINI_KEY)

# ── Constants ────────────────────────────────────────────────────────────
DEG2RAD = math.pi / 180
EARTH_R = 6371
DC_IMPACT_RADIUS_KM = 25

IEA_REFS = {
    "pue":              "IEA 4.2.1",
    "grid_utilization": "IEA 4.3.6",
    "idle_coefficient": "IEA 4.2.6",
    "energy_intensity": "IEA 4.4.2",
    "capacity_headroom":"IEA 5.2.2.2",
}


def _haversine(lat1, lng1, lat2, lng2):
    d_lat = (lat2 - lat1) * DEG2RAD
    d_lng = (lng2 - lng1) * DEG2RAD
    a = (math.sin(d_lat / 2) ** 2 +
         math.cos(lat1 * DEG2RAD) * math.cos(lat2 * DEG2RAD) *
         math.sin(d_lng / 2) ** 2)
    return EARTH_R * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def _dc_impact(substations, dcs):
    """Inverse-distance weighted DC load onto substations."""
    impact = [0.0] * len(substations)
    for dc in dcs:
        total_mva = dc["capacity"] * dc["pue"]
        pairs, s = [], 0
        for i, sub in enumerate(substations):
            km = _haversine(dc["lat"], dc["lon"], sub["lat"], sub["lng"])
            if 0.01 < km <= DC_IMPACT_RADIUS_KM:
                inv = 1.0 / km
                pairs.append((i, inv))
                s += inv
        if s == 0:
            continue
        for idx, inv in pairs:
            impact[idx] += total_mva * (inv / s)
    return impact


# ═══════════════════════════════════════════════════════════════════════
#  METRICS COMPUTATION
# ═══════════════════════════════════════════════════════════════════════
def compute_metrics(seven_day, dcs):
    """
    Compute 5 IEA-derived metrics across all available days.

    seven_day: {"days": [str], "substations": [{name, lat, lng, peak_mva, daily: {date: [vals]}}]}
    dcs:       [{"name", "capacity", "pue", "lat", "lon", "cooling"}]
    """
    subs = seven_day["substations"]
    days = seven_day["days"]
    impact = _dc_impact(subs, dcs) if dcs else [0.0] * len(subs)
    total_dc_mva = sum(dc["capacity"] * dc["pue"] for dc in dcs) if dcs else 0

    daily = []
    for day in days:
        max_steps = max((len(sub["daily"].get(day, [])) for sub in subs), default=0)
        if max_steps == 0:
            continue

        util_sum = 0.0
        idle_ct = 0
        total_ct = 0
        min_headroom = 1.0
        grid_mva_sum = 0.0
        active_subs = 0

        for t in range(max_steps):
            step_utils = []
            for i, sub in enumerate(subs):
                if sub["peak_mva"] <= 0:
                    continue
                vals = sub["daily"].get(day, [])
                base = vals[t] if t < len(vals) else 0.0
                total = base + impact[i]
                util = total / sub["peak_mva"]
                step_utils.append(util)
                grid_mva_sum += base

                if util < 0.2:
                    idle_ct += 1
                total_ct += 1

                headroom = max(0.0, (sub["peak_mva"] - total) / sub["peak_mva"])
                min_headroom = min(min_headroom, headroom)

            if step_utils:
                util_sum += sum(step_utils) / len(step_utils)
                if t == 0:
                    active_subs = len(step_utils)

        avg_util = util_sum / max_steps if max_steps > 0 else 0
        idle_coeff = idle_ct / total_ct if total_ct > 0 else 0
        avg_grid = grid_mva_sum / (max_steps * active_subs) if (max_steps > 0 and active_subs > 0) else 1
        e_intensity = total_dc_mva / avg_grid if avg_grid > 0 else 0

        daily.append({
            "date": day,
            "grid_utilization": round(avg_util * 100, 2),
            "idle_coefficient": round(idle_coeff, 4),
            "energy_intensity": round(e_intensity, 4),
            "capacity_headroom": round(min_headroom * 100, 2),
        })

    # Aggregate
    if dcs:
        fleet_pue = sum(dc["pue"] * dc["capacity"] for dc in dcs) / sum(dc["capacity"] for dc in dcs)
    else:
        fleet_pue = 0

    n = len(daily) or 1
    return {
        "pue": round(fleet_pue, 3),
        "grid_utilization": round(sum(d["grid_utilization"] for d in daily) / n, 2),
        "idle_coefficient": round(sum(d["idle_coefficient"] for d in daily) / n, 4),
        "energy_intensity": round(sum(d["energy_intensity"] for d in daily) / n, 4),
        "capacity_headroom": round(min((d["capacity_headroom"] for d in daily), default=100), 2),
        "daily": daily,
        "num_days": len(daily),
        "num_substations": len(subs),
        "num_affected": len([i for i in range(len(subs)) if impact[i] > 0.01]),
        "total_dc_mw": sum(dc["capacity"] for dc in dcs) if dcs else 0,
    }


# ═══════════════════════════════════════════════════════════════════════
#  GEMINI ANALYSIS
# ═══════════════════════════════════════════════════════════════════════
GEMINI_MODELS = ["gemini-2.5-flash", "gemini-2.0-flash-lite", "gemini-2.0-flash"]


def call_gemini(metrics, dcs, max_retries=3):
    """Send metrics to Gemini with model fallback and retry."""
    model = None

    dc_summary = "\n".join(
        f"  - {dc['name']}: {dc['capacity']} MW, PUE {dc['pue']}, "
        f"{dc.get('cooling', 'N/A')} cooling, at ({dc['lat']:.4f}, {dc['lon']:.4f})"
        for dc in dcs
    ) if dcs else "  No data centres placed (baseline grid analysis)"

    daily_table = "\n".join(
        f"  {d['date']}: Grid Util {d['grid_utilization']}% | "
        f"Idle Coeff {d['idle_coefficient']} | Energy Int {d['energy_intensity']} | "
        f"Headroom {d['capacity_headroom']}%"
        for d in metrics["daily"]
    )

    prompt = f"""You are an expert energy analyst specialising in data centre grid integration, 
using the IEA EDNA "Energy Efficiency Metrics for Data Centres" framework (October 2022).

Based on the following 7-day backtest simulation for data centre placement on the 
UK East Midlands electrical grid, produce a detailed executive report.

SIMULATION PARAMETERS
Data Centres Placed:
{dc_summary}

Total DC Demand: {metrics['total_dc_mw']} MW
Substations Monitored: {metrics['num_substations']}
Substations in DC Impact Radius: {metrics['num_affected']}

IEA METRICS (7-Day Aggregate)
1. PUE (Power Usage Effectiveness) [IEA 4.2.1]: {metrics['pue']}
   Benchmark: 1.0 = ideal, <1.2 = excellent, 1.2-1.4 = good, 1.4-1.6 = average, >1.6 = poor
2. Grid Utilization [IEA 4.3.6]: {metrics['grid_utilization']}%
   Benchmark: 40-65% = optimal, <30% = underutilized, >80% = stressed
3. Idle Coefficient [IEA 4.2.6]: {metrics['idle_coefficient']}
   Benchmark: <0.15 = excellent, 0.15-0.30 = acceptable, >0.30 = significant waste
4. Energy Intensity [IEA 4.4.2]: {metrics['energy_intensity']}
   Ratio of DC energy draw to average grid throughput. <0.05 = minimal, 0.05-0.15 = moderate, >0.15 = high
5. Capacity Headroom [IEA 5.2.2.2]: {metrics['capacity_headroom']}%
   Minimum remaining capacity over 7 days. >30% = comfortable, 15-30% = adequate, <15% = critical

DAY-BY-DAY BREAKDOWN
{daily_table}

Produce a report with EXACTLY these sections (use plain text, no markdown symbols):

1. EXECUTIVE SUMMARY
Write 2-3 concise paragraphs summarising the overall viability of the proposed data centre placement(s).
Include the key finding and whether the grid can support the additional load.

2. METRIC-BY-METRIC ANALYSIS
For each of the 5 metrics, write one paragraph explaining:
- What the score means in context of the IEA framework
- How it compares to industry benchmarks
- Any concerning trends in the daily data

3. RISK ASSESSMENT
List 4-6 specific risks as bullet points with severity (HIGH/MEDIUM/LOW).

4. RECOMMENDATIONS
Provide 4-6 numbered actionable recommendations for improving the placement viability.

5. OVERALL VIABILITY GRADE
Assign a single letter grade (A through F) with a one-sentence justification.
A = Excellent viability, minimal grid stress
B = Good viability, manageable stress
C = Acceptable with mitigations needed
D = Marginal, significant infrastructure upgrades required
E = Poor, major constraints identified
F = Not viable without fundamental changes

Keep language professional but accessible. Reference IEA section numbers.
Total response MUST be under 900 words."""

    import time
    last_exc = None
    for model_name in GEMINI_MODELS:
        model = genai.GenerativeModel(model_name)
        for attempt in range(max_retries):
            try:
                print(f"  Trying {model_name} (attempt {attempt + 1}) …")
                response = model.generate_content(prompt)
                return response.text
            except Exception as exc:
                last_exc = exc
                wait = 2 ** (attempt + 2)
                print(f"  {model_name} attempt {attempt + 1} failed: {exc}")
                if attempt < max_retries - 1:
                    time.sleep(wait)
        print(f"  All retries exhausted for {model_name}, trying next model …")
    raise last_exc


# ═══════════════════════════════════════════════════════════════════════
#  PDF GENERATION
# ═══════════════════════════════════════════════════════════════════════
class ReportPDF(FPDF):
    def header(self):
        if self.page_no() == 1:
            return
        self.set_font("Helvetica", "B", 9)
        self.set_text_color(56, 189, 186)
        self.cell(0, 8, "CityTwin  |  Data Centre Viability Report", new_x="LMARGIN", new_y="NEXT")
        self.set_draw_color(56, 189, 186)
        self.line(10, self.get_y(), 200, self.get_y())
        self.ln(4)

    def footer(self):
        self.set_y(-15)
        self.set_font("Helvetica", "I", 8)
        self.set_text_color(140, 140, 140)
        self.cell(0, 10, f"Page {self.page_no()}", align="C")


def _metric_color(name, value):
    """Return (r, g, b) indicating good/warn/bad for each metric."""
    if name == "pue":
        if value <= 1.3:  return (67, 160, 71)
        if value <= 1.6:  return (255, 193, 7)
        return (229, 57, 53)
    if name == "grid_utilization":
        if 35 <= value <= 70: return (67, 160, 71)
        if value <= 85:       return (255, 193, 7)
        return (229, 57, 53)
    if name == "idle_coefficient":
        if value <= 0.15: return (67, 160, 71)
        if value <= 0.30: return (255, 193, 7)
        return (229, 57, 53)
    if name == "energy_intensity":
        if value <= 0.05: return (67, 160, 71)
        if value <= 0.15: return (255, 193, 7)
        return (229, 57, 53)
    if name == "capacity_headroom":
        if value >= 30:   return (67, 160, 71)
        if value >= 15:   return (255, 193, 7)
        return (229, 57, 53)
    return (120, 120, 120)


def generate_pdf(metrics, dcs, gemini_text):
    pdf = ReportPDF()
    pdf.set_auto_page_break(auto=True, margin=20)

    # ── Title page ──────────────────────────────────────────────────
    pdf.add_page()
    pdf.ln(50)
    pdf.set_font("Helvetica", "B", 36)
    pdf.set_text_color(56, 189, 186)
    pdf.cell(0, 16, "CityTwin", new_x="LMARGIN", new_y="NEXT", align="C")
    pdf.set_font("Helvetica", "", 16)
    pdf.set_text_color(80, 80, 80)
    pdf.cell(0, 10, "Data Centre Viability Report", new_x="LMARGIN", new_y="NEXT", align="C")
    pdf.ln(6)
    pdf.set_font("Helvetica", "", 10)
    pdf.set_text_color(140, 140, 140)
    pdf.cell(0, 8,
             f"East Midlands Grid  |  {metrics['num_days']}-Day Backtest  |  "
             f"Generated {_time.strftime('%Y-%m-%d %H:%M UTC')}",
             new_x="LMARGIN", new_y="NEXT", align="C")

    pdf.ln(25)
    pdf.set_font("Helvetica", "B", 12)
    pdf.set_text_color(50, 50, 50)
    pdf.cell(0, 8, "Simulated Data Centres", new_x="LMARGIN", new_y="NEXT", align="C")
    pdf.ln(4)

    pdf.set_font("Helvetica", "", 10)
    if dcs:
        for dc in dcs:
            pdf.set_text_color(70, 70, 70)
            pdf.cell(0, 7,
                     f"{dc['name']}  --  {dc['capacity']} MW  |  PUE {dc['pue']}  |  "
                     f"{dc.get('cooling', 'N/A').title()} Cooling",
                     new_x="LMARGIN", new_y="NEXT", align="C")
    else:
        pdf.set_text_color(140, 140, 140)
        pdf.cell(0, 7, "Baseline grid analysis (no data centres placed)",
                 new_x="LMARGIN", new_y="NEXT", align="C")

    # ── Metrics Dashboard ───────────────────────────────────────────
    pdf.add_page()
    pdf.set_font("Helvetica", "B", 18)
    pdf.set_text_color(30, 30, 30)
    pdf.cell(0, 14, "IEA Energy Efficiency Metrics", new_x="LMARGIN", new_y="NEXT")
    pdf.ln(4)

    metric_rows = [
        ("pue",              "PUE",               f"{metrics['pue']:.2f}",
         "Total Facility Energy / IT Equipment Energy"),
        ("grid_utilization", "Grid Utilization",   f"{metrics['grid_utilization']:.1f}%",
         "Average load factor across affected substations"),
        ("idle_coefficient", "Idle Coefficient",   f"{metrics['idle_coefficient']:.3f}",
         "Fraction of infrastructure running below 20% load"),
        ("energy_intensity", "Energy Intensity",   f"{metrics['energy_intensity']:.4f}",
         "DC energy draw relative to average grid throughput"),
        ("capacity_headroom","Capacity Headroom",  f"{metrics['capacity_headroom']:.1f}%",
         "Minimum remaining grid capacity over simulation"),
    ]

    for idx, (key, name, value_str, desc) in enumerate(metric_rows):
        y = pdf.get_y()
        pdf.set_fill_color(245, 247, 250)
        pdf.rect(10, y, 190, 20, "F")

        r, g, b = _metric_color(key, metrics[key])

        pdf.set_xy(14, y + 2)
        pdf.set_font("Helvetica", "B", 12)
        pdf.set_text_color(30, 30, 30)
        pdf.cell(80, 8, f"{idx + 1}. {name}")

        pdf.set_font("Helvetica", "B", 16)
        pdf.set_text_color(r, g, b)
        pdf.cell(40, 8, value_str, align="R")

        pdf.set_font("Helvetica", "", 8)
        pdf.set_text_color(140, 140, 140)
        pdf.cell(56, 8, IEA_REFS[key], align="R", new_x="LMARGIN", new_y="NEXT")

        pdf.set_xy(14, y + 12)
        pdf.set_font("Helvetica", "I", 8)
        pdf.set_text_color(100, 100, 100)
        pdf.cell(0, 6, desc, new_x="LMARGIN", new_y="NEXT")

        pdf.ln(4)

    # ── 7-Day Trend Table ───────────────────────────────────────────
    pdf.ln(6)
    pdf.set_font("Helvetica", "B", 14)
    pdf.set_text_color(30, 30, 30)
    pdf.cell(0, 10, f"{metrics['num_days']}-Day Trend", new_x="LMARGIN", new_y="NEXT")
    pdf.ln(2)

    col_defs = [("Day", 34), ("Grid Util %", 36), ("Idle Coeff", 36),
                ("Energy Int", 36), ("Headroom %", 36)]
    pdf.set_font("Helvetica", "B", 8)
    pdf.set_fill_color(56, 189, 186)
    pdf.set_text_color(255, 255, 255)
    for name, w in col_defs:
        pdf.cell(w, 8, name, border=1, fill=True, align="C")
    pdf.ln()

    pdf.set_font("Helvetica", "", 8)
    pdf.set_text_color(50, 50, 50)
    for i, d in enumerate(metrics["daily"]):
        pdf.set_fill_color(250, 252, 255) if i % 2 == 0 else pdf.set_fill_color(255, 255, 255)
        pdf.cell(34, 7, d["date"], border=1, align="C", fill=True)
        pdf.cell(36, 7, f"{d['grid_utilization']:.1f}", border=1, align="C", fill=True)
        pdf.cell(36, 7, f"{d['idle_coefficient']:.3f}", border=1, align="C", fill=True)
        pdf.cell(36, 7, f"{d['energy_intensity']:.4f}", border=1, align="C", fill=True)
        pdf.cell(36, 7, f"{d['capacity_headroom']:.1f}", border=1, align="C", fill=True)
        pdf.ln()

    # ── Gemini AI Analysis ──────────────────────────────────────────
    pdf.add_page()
    pdf.set_font("Helvetica", "B", 18)
    pdf.set_text_color(30, 30, 30)
    pdf.cell(0, 14, "AI-Powered Analysis", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", "I", 8)
    pdf.set_text_color(140, 140, 140)
    pdf.cell(0, 6,
             "Generated by Google Gemini  |  IEA EDNA Energy Efficiency Metrics framework (Oct 2022)",
             new_x="LMARGIN", new_y="NEXT")
    pdf.ln(6)

    section_headers = [
        "1. EXECUTIVE SUMMARY", "2. METRIC-BY-METRIC ANALYSIS", "2. METRIC ANALYSIS",
        "3. RISK ASSESSMENT", "4. RECOMMENDATIONS", "5. OVERALL VIABILITY GRADE",
        "5. OVERALL GRADE", "EXECUTIVE SUMMARY", "METRIC-BY-METRIC", "METRIC ANALYSIS",
        "RISK ASSESSMENT", "RECOMMENDATIONS", "OVERALL VIABILITY", "OVERALL GRADE",
    ]

    pdf.set_font("Helvetica", "", 9)
    pdf.set_text_color(40, 40, 40)

    clean_text = gemini_text.encode("ascii", "replace").decode("ascii")

    def _safe_multi(w, h, txt):
        pdf.set_x(pdf.l_margin)
        try:
            pdf.multi_cell(w if w > 0 else 0, h, txt)
        except Exception:
            for chunk in [txt[i:i+90] for i in range(0, len(txt), 90)]:
                pdf.cell(0, h, chunk, new_x="LMARGIN", new_y="NEXT")

    for raw_line in clean_text.split("\n"):
        line = raw_line.strip().lstrip("#").strip()
        while line.startswith("**") and line.endswith("**"):
            line = line[2:-2].strip()
        line = line.replace("**", "").replace("__", "")
        if not line:
            pdf.ln(3)
            continue

        is_header = any(line.upper().startswith(h) for h in section_headers)
        if is_header:
            pdf.ln(4)
            pdf.set_font("Helvetica", "B", 12)
            pdf.set_text_color(56, 189, 186)
            _safe_multi(0, 6, line)
            pdf.set_font("Helvetica", "", 9)
            pdf.set_text_color(40, 40, 40)
        elif line.startswith("-") or line.startswith("*"):
            bullet_text = line.lstrip("-* ").strip()
            pdf.set_x(pdf.l_margin + 6)
            try:
                pdf.multi_cell(0, 5, "- " + bullet_text)
            except Exception:
                pdf.set_x(pdf.l_margin)
                _safe_multi(0, 5, "- " + bullet_text)
        else:
            _safe_multi(0, 5, line)

    # ── Footer disclaimer ───────────────────────────────────────────
    pdf.ln(10)
    pdf.set_draw_color(200, 200, 200)
    pdf.line(10, pdf.get_y(), 200, pdf.get_y())
    pdf.ln(4)
    pdf.set_font("Helvetica", "I", 7)
    pdf.set_text_color(160, 160, 160)
    pdf.multi_cell(0, 4,
                   "This report is generated automatically using simulation data from the National Grid "
                   "East Midlands Connected Data API and AI analysis from Google Gemini. Metrics are derived "
                   "from the IEA EDNA framework. Results should be validated with detailed engineering studies "
                   "before making investment decisions.")

    return pdf.output()


# ═══════════════════════════════════════════════════════════════════════
#  PUBLIC API
# ═══════════════════════════════════════════════════════════════════════
def generate_report(seven_day_path, dcs):
    """
    Main entry point.  Returns (pdf_bytes, metrics_dict, gemini_text).
    """
    seven_day = json.loads(Path(seven_day_path).read_text())
    metrics = compute_metrics(seven_day, dcs)
    gemini_text = call_gemini(metrics, dcs)
    pdf_bytes = generate_pdf(metrics, dcs, gemini_text)
    return pdf_bytes, metrics, gemini_text
