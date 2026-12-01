// Accès aux sources de données, avec cache local et repli hors ligne.
import { cacheGet, cacheSet } from './store.js';

const MIN = 60_000;
const DAY = 86_400_000;

/** Requête JSON avec délai maximal (un serveur lent ne doit jamais bloquer l'affichage). */
async function getJSON(url, { allow404 = false, timeout = 15_000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
    if (allow404 && r.status === 404) return null;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Renvoie { data, t, stale } : les données en cache si elles sont récentes,
 * sinon une requête réseau ; en cas d'échec réseau, les dernières données connues.
 */
async function cached(key, ttl, fetcher, { force = false } = {}) {
  const c = cacheGet(key);
  if (!force && c && Date.now() - c.t < ttl) return { data: c.data, t: c.t, stale: false };
  try {
    const data = await fetcher();
    cacheSet(key, data);
    return { data, t: Date.now(), stale: false };
  } catch (err) {
    if (c) return { data: c.data, t: c.t, stale: true, error: err };
    throw err;
  }
}

/* ---------- Communes (geo.api.gouv.fr) ---------- */

const COMMUNE_FIELDS = 'nom,code,codesPostaux,centre,departement';

function toPlace(c) {
  return {
    code: c.code,
    nom: c.nom,
    cp: (c.codesPostaux || [])[0] || '',
    dep: c.departement?.code || '',
    depNom: c.departement?.nom || '',
    lat: c.centre?.coordinates?.[1],
    lon: c.centre?.coordinates?.[0],
  };
}

export async function searchCommunes(q) {
  q = q.trim();
  if (q.length < 2) return [];
  const param = /^\d{5}$/.test(q) ? `codePostal=${q}` : `nom=${encodeURIComponent(q)}`;
  const list = await getJSON(
    `https://geo.api.gouv.fr/communes?${param}&fields=${COMMUNE_FIELDS}&boost=population&limit=8`
  );
  const places = list.map(toPlace).filter((p) => p.lat != null);
  for (const p of places) cacheSet('commune.' + p.code, p);
  return places;
}

/* ---------- Lieux-dits, hameaux, plans d'eau (géocodeur IGN) ---------- */

// Catégories IGN retenues : hameaux, quartiers (ex. Port-à-Binson, Reuil), lacs et étangs.
const POI_CATS = ['lieu-dit habité', 'quartier', "plan d'eau"];

const lieuCode = (lat, lon) => 'L' + `${lat.toFixed(4)}_${lon.toFixed(4)}`.replace(/[.-]/g, (m) => (m === '.' ? 'd' : 'm'));
const parseLieuCode = (code) => code.slice(1).replace(/d/g, '.').replace(/m/g, '-').split('_').map(Number);

export async function searchLieux(q) {
  q = q.trim();
  if (q.length < 3 || /^\d+$/.test(q)) return [];
  const d = await getJSON(
    `https://data.geopf.fr/geocodage/search?q=${encodeURIComponent(q)}&index=poi&limit=20`,
    { timeout: 8000 }
  );
  const seen = new Set();
  const out = [];
  for (const f of d.features || []) {
    const p = f.properties || {};
    const cats = p.category || [];
    const type = cats.includes("plan d'eau") ? "plan d'eau" : cats.includes('quartier') ? 'quartier' : cats.includes('lieu-dit habité') ? 'lieu-dit' : null;
    if (!type || !POI_CATS.some((c) => cats.includes(c))) continue;
    const nom = (Array.isArray(p.name) ? p.name[0] : p.name) || '';
    const commune = (p.city || [])[0] || '';
    // Un lieu-dit qui porte le nom de sa commune est un doublon de la commune.
    if (!nom || nom === commune) continue;
    const [lon, lat] = f.geometry.coordinates;
    const key = nom + '|' + ((p.citycode || [])[0] || '');
    if (seen.has(key)) continue;
    seen.add(key);
    const lieu = {
      code: lieuCode(lat, lon),
      nom,
      type,
      sous: commune,
      cp: (p.postcode || [])[0] || '',
      dep: '',
      depNom: '',
      lat,
      lon,
    };
    cacheSet('lieu.' + lieu.code, lieu);
    out.push(lieu);
  }
  return out.slice(0, 6);
}

/** Commune contenant un point (pour le département d'un lieu-dit). */
async function communeAt(lat, lon) {
  const list = await getJSON(
    `https://geo.api.gouv.fr/communes?lat=${lat}&lon=${lon}&fields=nom,code,codesPostaux,departement`
  );
  return list[0] || null;
}

/** Résout un code de lieu : commune (code INSEE) ou lieu-dit (code « L… »). */
export async function getPlace(code) {
  if (!code.startsWith('L')) return getCommune(code);
  const c = cacheGet('lieu.' + code);
  let lieu = c?.data;
  if (!lieu) {
    const [lat, lon] = parseLieuCode(code);
    lieu = { code, nom: '', type: 'lieu-dit', sous: '', cp: '', dep: '', depNom: '', lat, lon };
  }
  if (!lieu.dep) {
    try {
      const com = await communeAt(lieu.lat, lieu.lon);
      if (com) {
        lieu.dep = com.departement?.code || '';
        lieu.depNom = com.departement?.nom || '';
        lieu.cp = lieu.cp || (com.codesPostaux || [])[0] || '';
        lieu.sous = lieu.sous || com.nom;
        lieu.nom = lieu.nom || `Près de ${com.nom}`;
        cacheSet('lieu.' + code, lieu);
      }
    } catch {
      /* hors ligne : on garde ce qu'on a */
    }
  }
  if (!lieu.nom) lieu.nom = 'Lieu-dit';
  return lieu;
}

export async function getCommune(code) {
  const r = await cached('commune.' + code, 90 * DAY, async () => {
    const c = await getJSON(`https://geo.api.gouv.fr/communes/${code}?fields=${COMMUNE_FIELDS}`);
    return toPlace(c);
  });
  return r.data;
}

/* ---------- Météo (Open-Meteo, modèles Météo-France inclus) ---------- */

const HOURLY = [
  'temperature_2m',
  'pressure_msl',
  'precipitation',
  'cloud_cover',
  'wind_speed_10m',
  'wind_gusts_10m',
  'wind_direction_10m',
  'weather_code',
  'uv_index',
];
const DAILY = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'precipitation_sum',
  'sunrise',
  'sunset',
  'uv_index_max',
  'wind_speed_10m_max',
  'wind_gusts_10m_max',
  'wind_direction_10m_dominant',
  'cloud_cover_mean',
];

export function getForecast(lat, lon, opts) {
  const la = lat.toFixed(3);
  const lo = lon.toFixed(3);
  return cached(
    `meteo2.${la},${lo}`,
    30 * MIN,
    async () => {
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${la}&longitude=${lo}` +
        `&hourly=${HOURLY.join(',')}&daily=${DAILY.join(',')}` +
        `&past_days=14&forecast_days=16&timezone=Europe%2FParis&timeformat=unixtime&wind_speed_unit=kmh`;
      const d = await getJSON(url);
      // Passage des horodatages en millisecondes.
      d.hourly.time = d.hourly.time.map((s) => s * 1000);
      d.daily.time = d.daily.time.map((s) => s * 1000);
      d.daily.sunrise = d.daily.sunrise.map((s) => s * 1000);
      d.daily.sunset = d.daily.sunset.map((s) => s * 1000);
      return { hourly: d.hourly, daily: d.daily, elevation: d.elevation };
    },
    opts
  );
}

/* ---------- Historique de pluie (archives Open-Meteo) ---------- */

const ARCHIVE = 'https://archive-api.open-meteo.com/v1/archive';
const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Pluie journalière depuis le 1er du mois il y a 12 mois jusqu'à hier : { debut, jours: [mm…] }. */
export function getRainHistory(lat, lon, opts) {
  const la = lat.toFixed(2);
  const lo = lon.toFixed(2);
  return cached(
    `pluiehist.${la},${lo}`,
    6 * 3_600_000,
    async () => {
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth() - 12, 1);
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      const d = await getJSON(
        `${ARCHIVE}?latitude=${la}&longitude=${lo}&start_date=${ymd(start)}&end_date=${ymd(end)}` +
          `&daily=precipitation_sum&timezone=Europe%2FParis`
      );
      return { debut: d.daily.time[0], jours: d.daily.precipitation_sum };
    },
    opts
  );
}

/** Normales mensuelles de pluie 1991-2020 (mm), calculées sur les archives : [12 valeurs]. */
export function getRainNormals(lat, lon) {
  const la = lat.toFixed(1);
  const lo = lon.toFixed(1);
  return cached(`pluienorm.${la},${lo}`, 365 * DAY, async () => {
    const d = await getJSON(
      `${ARCHIVE}?latitude=${la}&longitude=${lo}&start_date=1991-01-01&end_date=2020-12-31` +
        `&daily=precipitation_sum&timezone=Europe%2FParis`
    );
    const sums = new Array(12).fill(0);
    d.daily.time.forEach((t, i) => {
      sums[Number(t.slice(5, 7)) - 1] += d.daily.precipitation_sum[i] || 0;
    });
    return sums.map((s) => Math.round((s / 30) * 10) / 10);
  });
}

/* ---------- Hydrométrie (Hub'Eau = données Vigicrues / HydroPortail) ---------- */

const HUBEAU = 'https://hubeau.eaufrance.fr/api/v2/hydrometrie';

export function haversineKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

export async function getNearbyStations(lat, lon, km = 25) {
  const r = await cached(`stations.${lat.toFixed(3)},${lon.toFixed(3)}`, 7 * DAY, async () => {
    const url =
      `${HUBEAU}/referentiel/stations?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
      `&distance=${km}&en_service=true&format=json&size=200` +
      `&fields=code_station,libelle_station,libelle_cours_eau,longitude_station,latitude_station`;
    const d = await getJSON(url);
    return (d.data || []).map((s) => ({
      code: s.code_station,
      libelle: s.libelle_station,
      coursEau: s.libelle_cours_eau || '',
      lat: s.latitude_station,
      lon: s.longitude_station,
    }));
  });
  return r.data
    .map((s) => ({ ...s, km: haversineKm(lat, lon, s.lat, s.lon) }))
    .sort((a, b) => a.km - b.km);
}

// Garde au plus un point par pas de `stepMs` pour alléger le stockage.
function thin(points, stepMs) {
  const out = [];
  let last = -Infinity;
  for (const p of points) {
    if (p[0] - last >= stepMs) {
      out.push(p);
      last = p[0];
    }
  }
  const lastPt = points[points.length - 1];
  if (lastPt && out[out.length - 1] !== lastPt) out.push(lastPt);
  return out;
}

const toSerie = (pts) => {
  pts.sort((x, y) => x[0] - y[0]); // tri local : le tri côté serveur (sort=asc) peut prendre plusieurs minutes
  // Pas de 20 min sur les 3 derniers jours, 1 h au-delà (allège le stockage).
  const cut = Date.now() - 3 * DAY;
  return [...thin(pts.filter((p) => p[0] < cut), 60 * MIN), ...thin(pts.filter((p) => p[0] >= cut), 20 * MIN)];
};

/** Hauteur (H, mm) et débit (Q, l/s) en une seule requête, convertis en m et m³/s. */
async function fetchHQ(code, since) {
  const d = await getJSON(
    `${HUBEAU}/observations_tr?code_entite=${code}&date_debut_obs=${since}&size=20000` +
      `&fields=date_obs,resultat_obs,grandeur_hydro`,
    { timeout: 15_000 }
  );
  const H = [];
  const Q = [];
  for (const o of d.data || []) {
    if (o.resultat_obs == null) continue;
    const pt = [Date.parse(o.date_obs), o.resultat_obs / 1000];
    if (o.grandeur_hydro === 'H') H.push(pt);
    else if (o.grandeur_hydro === 'Q') Q.push(pt);
  }
  return { H: toSerie(H), Q: toSerie(Q) };
}

/** Débit moyen journalier sur 13 mois (données élaborées Hub'Eau) : [[t, m³/s], …]. */
export function getDailyFlows(code, opts) {
  return cached(
    'qmj2.' + code,
    12 * 3_600_000,
    async () => {
      const start = new Date(Date.now() - 395 * DAY).toISOString().slice(0, 10);
      const end = new Date().toISOString().slice(0, 10);
      // La date de fin est indispensable : sans elle, Hub'Eau peut mettre 2 min à répondre.
      const d = await getJSON(
        `${HUBEAU}/obs_elab?code_entite=${code}&grandeur_hydro_elab=QmnJ&date_debut_obs_elab=${start}` +
          `&date_fin_obs_elab=${end}&size=500&fields=date_obs_elab,resultat_obs_elab`,
        { timeout: 12_000 }
      );
      return (d.data || [])
        .filter((o) => o.resultat_obs_elab != null)
        .map((o) => {
          const [y, m, dd] = o.date_obs_elab.split('-').map(Number);
          return [new Date(y, m - 1, dd, 12).getTime(), o.resultat_obs_elab / 1000];
        })
        .sort((a, b) => a[0] - b[0]);
    },
    opts
  );
}

/**
 * Hauteurs et débits des `days` derniers jours (3, 8 ou 30).
 * - une période plus longue déjà en cache et récente est réutilisée ;
 * - sinon, les dernières mesures connues (moins de 24 h) sont renvoyées tout de suite avec
 *   `refresh` : une promesse qui donnera les mesures à jour (Hub'Eau peut être lent).
 */
export async function getObservations(code, { days = 8, force = false } = {}) {
  const ttl = 15 * MIN;
  const key = `hydro${days}.${code}`;
  const fresh = async () => {
    const since = new Date(Date.now() - days * DAY).toISOString().slice(0, 19) + 'Z';
    let r;
    try {
      r = await fetchHQ(code, since);
    } catch {
      // Une seconde tentative : le serveur échoue ou bloque parfois ponctuellement.
      await new Promise((res) => setTimeout(res, 600));
      r = await fetchHQ(code, since);
    }
    cacheSet(key, r);
    return { data: r, t: Date.now(), stale: false };
  };

  let old = null;
  for (const d of [30, 8, 3]) {
    const c = cacheGet(`hydro${d}.${code}`);
    if (!c) continue;
    if (d >= days && !force && Date.now() - c.t < ttl) return { data: c.data, t: c.t, stale: false };
    // Une période plus courte en cache sert d'affichage provisoire en attendant la complète.
    if (!old || c.t > old.t) old = c;
  }
  if (old && Date.now() - old.t < DAY) {
    const refresh = fresh().catch(() => null);
    return { data: old.data, t: old.t, stale: false, updating: true, refresh };
  }
  try {
    return await fresh();
  } catch (err) {
    if (old) return { data: old.data, t: old.t, stale: true, error: err };
    throw err;
  }
}

/* ---------- Vigilances (fichiers générés toutes les heures par GitHub Actions) ---------- */

export function getVigicrues(opts) {
  return cached('vigicrues', 20 * MIN, () => getJSON('data/vigicrues.json', { allow404: true }), opts).catch(
    () => ({ data: null })
  );
}

export function getVigilanceMeteo(opts) {
  return cached('vigimeteo', 20 * MIN, () => getJSON('data/vigilance-meteo.json', { allow404: true }), opts).catch(
    () => ({ data: null })
  );
}
