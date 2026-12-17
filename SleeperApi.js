const API = 'https://api.sleeper.app/v1';
let lastApiError_ = '';   // most recent request failure, shown in the Info tab

function apiGet_(path) { return apiFetch_(path, false); }

// asText=true returns the raw response text (used for the very large player list).
function apiFetch_(path, asText) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = UrlFetchApp.fetch(API + path, { muteHttpExceptions: true });
      const code = res.getResponseCode();
      if (code === 200) return asText ? res.getContentText() : JSON.parse(res.getContentText());
      if (code === 404) return null;
      lastApiError_ = 'HTTP ' + code + ' from ' + path;
      if (code !== 429 && code < 500) break;
    } catch (e) { lastApiError_ = String(e && e.message ? e.message : e); }
    Utilities.sleep(1000 * (attempt + 1));
  }
  return undefined;   // undefined = request failed; null = Sleeper returned nothing
}

function apiGetMany_(paths) {
  const out = new Array(paths.length);
  for (let i = 0; i < paths.length; i += CONFIG.BATCH_SIZE) {
    const slice = paths.slice(i, i + CONFIG.BATCH_SIZE);
    let responses = [];
    try {
      responses = UrlFetchApp.fetchAll(slice.map(p => ({ url: API + p, muteHttpExceptions: true })));
    } catch (e) { /* fall through to individual retries */ }
    slice.forEach((p, k) => {
      const r = responses[k];
      let val;
      if (r) {
        const code = r.getResponseCode();
        if (code === 200) { try { val = JSON.parse(r.getContentText()); } catch (e) { /* retry below */ } }
        else if (code === 404) val = null;
      }
      out[i + k] = val === undefined ? apiGet_(p) : val;
    });
    if (i + CONFIG.BATCH_SIZE < paths.length) Utilities.sleep(CONFIG.BATCH_PAUSE_MS);
  }
  return out;
}

