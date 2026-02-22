#!/usr/bin/env python3
"""
Flask server for CityTwin.
  - Serves the Cesium frontend from HackLDN/cesium/
  - POST /api/generate-report  → runs 7-day backtest scoring + Gemini analysis → PDF
"""

import time as _time
from io import BytesIO
from pathlib import Path

from flask import Flask, request, send_file, send_from_directory

from report_engine import generate_report

CESIUM_DIR = str(Path(__file__).parent / "cesium")

app = Flask(__name__, static_folder=CESIUM_DIR, static_url_path="")


@app.route("/")
def index():
    return send_from_directory(CESIUM_DIR, "index.html")


@app.route("/<path:path>")
def static_files(path):
    return send_from_directory(CESIUM_DIR, path)


@app.route("/api/generate-report", methods=["POST"])
def api_generate_report():
    data = request.get_json(force=True)
    dcs = data.get("dataCentres", [])
    wts = data.get("windTurbines", [])

    seven_day_path = Path(CESIUM_DIR) / "grid_7day.json"
    if not seven_day_path.exists():
        return {"error": "grid_7day.json not found – run fetch_grid_data.py first"}, 404

    pdf_bytes, metrics, _ = generate_report(str(seven_day_path), dcs, wts)

    ts = _time.strftime("%Y%m%d-%H%M")
    return send_file(
        BytesIO(pdf_bytes),
        mimetype="application/pdf",
        as_attachment=True,
        download_name=f"citytwin-report-{ts}.pdf",
    )


if __name__ == "__main__":
    print(f"Serving CityTwin from {CESIUM_DIR}")
    print("Open http://localhost:8765")
    app.run(host="0.0.0.0", port=8765, debug=False)
