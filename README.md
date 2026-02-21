# HackLDN

## Cesium London 3D

Run the app through the backend:

1. `cd HackLDN`
2. `python3 -m venv .venv`
3. `source .venv/bin/activate`
4. `pip install -r requirements.txt`
5. `python app.py`
6. Open `http://127.0.0.1:5000`

For London terrain and 3D buildings, set a local token file (ignored by git):

1. Create `HackLDN/cesium/token.local.js`
2. Add:
`window.CESIUM_ION_TOKEN = "YOUR_TOKEN_HERE";`

You can still override with URL:
`http://127.0.0.1:5000/?ionToken=YOUR_TOKEN`

## National Grid API Simulation

The Cesium simulation now calls `app.py` backend endpoint:

- `GET /api/london-intensity`

The backend encapsulates National Grid ESO Carbon Intensity API logic for London (`regionid 13`), normalizes response periods, and caches data.

Notes:
- Browser only talks to local backend, not directly to National Grid API.
- Backend needs internet access to call `https://api.carbonintensity.org.uk`.
- If upstream API fails and cached data exists, stale cached data is returned.
