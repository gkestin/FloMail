/**
 * In-memory stand-in for src/lib/server/firebase-admin.ts, aliased in by
 * scripts/test-brain.mjs so the real agent loop, session persistence, intro
 * cache and diagnostics can run without Firestore. Only what those modules
 * use is implemented: doc get/set/update/delete, sub-collections, simple
 * queries (where / orderBy / limit), collection groups, batches, transactions and getAll.
 */
const store = new Map(); // document path → data
let autoId = 0;

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isDelete = (v) => !!v && typeof v === 'object' && v.constructor && v.constructor.name === 'DeleteTransform';
const isArrayUnion = (v) => !!v && typeof v === 'object' && v.constructor && v.constructor.name === 'ArrayUnionTransform';
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const read = (data, field) => field.split('.').reduce((o, k) => (o == null ? undefined : o[k]), data);

/** Applies an update map (dotted paths, FieldValue.delete()) to a plain object. */
function applyUpdate(target, patch) {
  for (const [path, value] of Object.entries(patch)) {
    const keys = path.split('.');
    let node = target;
    for (const key of keys.slice(0, -1)) {
      if (!node[key] || typeof node[key] !== 'object') node[key] = {};
      node = node[key];
    }
    const leaf = keys[keys.length - 1];
    if (isDelete(value)) delete node[leaf];
    else if (isArrayUnion(value)) {
      const current = Array.isArray(node[leaf]) ? node[leaf] : [];
      node[leaf] = [...current, ...clone(value.elements).filter((e) => !current.some((c) => sameJson(c, e)))];
    } else if (value !== undefined) node[leaf] = clone(value);
  }
}

function snapshot(path) {
  const data = store.get(path);
  return {
    exists: data !== undefined,
    id: path.split('/').pop(),
    ref: docRef(path),
    data: () => clone(data),
    get: (field) => clone(read(data, field)),
  };
}

function docRef(path) {
  return {
    path,
    id: path.split('/').pop(),
    get firestore() {
      return db;
    },
    get: async () => snapshot(path),
    set: async (data, options) => {
      const next = options && options.merge ? clone(store.get(path)) || {} : {};
      for (const [key, value] of Object.entries(data)) {
        if (isDelete(value)) delete next[key];
        else if (value !== undefined) next[key] = clone(value);
      }
      store.set(path, next);
    },
    update: async (patch) => {
      if (!store.has(path)) throw Object.assign(new Error(`NOT_FOUND: ${path}`), { code: 5 });
      const next = clone(store.get(path));
      applyUpdate(next, patch);
      store.set(path, next);
    },
    delete: async () => {
      store.delete(path);
    },
    collection: (name) => collectionRef(`${path}/${name}`),
  };
}

const OPS = { '==': (a, b) => a === b, '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b };

function collectionRef(path, group = false) {
  // A collection group: every document whose parent collection is named `path`, at any depth.
  const children = () =>
    group
      ? [...store.keys()].filter((k) => {
          const parts = k.split('/');
          return parts.length >= 2 && parts.length % 2 === 0 && parts[parts.length - 2] === path;
        })
      : [...store.keys()].filter((k) => k.startsWith(`${path}/`) && !k.slice(path.length + 1).includes('/'));
  const query = (filters, order, max, skip = 0) => ({
    where: (field, op, value) => query([...filters, [field, op, value]], order, max, skip),
    orderBy: (field, direction) => query(filters, [field, direction === 'desc' ? -1 : 1], max, skip),
    limit: (n) => query(filters, order, n, skip),
    offset: (n) => query(filters, order, max, n),
    get: async () => {
      let docs = children().map(snapshot).filter((s) => filters.every(([f, op, v]) => s.get(f) !== undefined && OPS[op](s.get(f), v)));
      if (order) docs.sort((a, b) => (a.get(order[0]) > b.get(order[0]) ? 1 : a.get(order[0]) < b.get(order[0]) ? -1 : 0) * order[1]);
      if (skip) docs = docs.slice(skip);
      if (max) docs = docs.slice(0, max);
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });
  return {
    path,
    doc: (id) => docRef(`${path}/${id || `auto${++autoId}`}`),
    add: async (data) => {
      const ref = docRef(`${path}/auto${++autoId}`);
      await ref.set(data);
      return ref;
    },
    ...query([], null, 0),
  };
}

const db = {
  doc: docRef,
  collection: (path) => collectionRef(path),
  collectionGroup: (name) => collectionRef(name, true),
  getAll: async (...refs) => Promise.all(refs.map((r) => r.get())),
  batch: () => {
    const ops = [];
    return {
      set: (ref, data, options) => ops.push(() => ref.set(data, options)),
      update: (ref, data) => ops.push(() => ref.update(data)),
      delete: (ref) => ops.push(() => ref.delete()),
      commit: async () => {
        for (const op of ops) await op();
      },
    };
  },
  // Transactions are serialised, as Firestore does for transactions that touch the same document.
  runTransaction: (fn) => {
    const result = txQueue.then(() => runOneTransaction(fn));
    txQueue = result.catch(() => undefined);
    return result;
  },
};

let txQueue = Promise.resolve();

const txApi = {
  runOneTransaction: async (fn) => {
    const writes = [];
    const result = await fn({
      get: (ref) => ref.get(),
      set: (ref, data, options) => writes.push(() => ref.set(data, options)),
      update: (ref, data) => writes.push(() => ref.update(data)),
      delete: (ref) => writes.push(() => ref.delete()),
    });
    for (const write of writes) await write();
    return result;
  },
};
const runOneTransaction = txApi.runOneTransaction;

module.exports = { adminDb: () => db, adminAuth: () => ({}), store };
