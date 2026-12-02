'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const originalLoad = Module._load;
let nodeHelper;
let immichApi;
Module._load = function (request, parent, isMain) {
  if (request === 'node_helper') return { create: (definition) => definition };
  if (request === 'logger') return { debug() {}, error() {}, info() {}, warn() {} };
  return originalLoad.call(this, request, parent, isMain);
};
try {
  nodeHelper = require('../node_helper');
  immichApi = require('../immichApi');
} finally {
  Module._load = originalLoad;
}

test('chooses a random starting album index within the candidate list', (t) => {
  const originalRandom = Math.random;
  t.after(() => {
    Math.random = originalRandom;
  });

  Math.random = () => 0;
  assert.equal(nodeHelper._randomAlbumIndex(4), 0);

  Math.random = () => 0.74;
  assert.equal(nodeHelper._randomAlbumIndex(4), 2);

  Math.random = () => 0.999;
  assert.equal(nodeHelper._randomAlbumIndex(4), 3);
  assert.equal(nodeHelper._randomAlbumIndex(1), 0);
  assert.equal(nodeHelper._randomAlbumIndex(0), 0);
});

test('retries an initial Immich load every five minutes until it succeeds', async (t) => {
  const keys = [
    'init',
    'getAlbumNameToIdMap',
    'getAlbumAssetsForAlbumIds',
    'getImageLink',
    'getVideoLink',
    'previewCache',
    'videoCache'
  ];
  const originals = Object.fromEntries(keys.map((key) => [key, immichApi[key]]));
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  t.after(() => {
    for (const key of keys) immichApi[key] = originals[key];
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  });

  let initCalls = 0;
  immichApi.init = async () => {
    initCalls += 1;
    if (initCalls === 1) throw new Error('Immich is unavailable');
  };
  immichApi.getAlbumNameToIdMap = async () => new Map([['Album', 'album-1']]);
  immichApi.getAlbumAssetsForAlbumIds = async (_albumIds, { onPage }) => {
    const assets = [{
      id: 'asset-1',
      type: 'IMAGE',
      originalFileName: 'photo.jpg',
      updatedAt: 'version-1'
    }];
    onPage(assets);
    return assets;
  };
  immichApi.getImageLink = (id) => `/preview/${id}`;
  immichApi.getVideoLink = (id) => `/video/${id}`;
  immichApi.previewCache = null;
  immichApi.videoCache = null;

  const timers = [];
  global.setTimeout = (callback, delay) => {
    const timer = { callback, delay };
    timers.push(timer);
    return timer;
  };
  global.clearTimeout = () => {};

  const notifications = [];
  const context = {
    name: 'MMM-ImmichTileSlideShow',
    expressApp: {},
    _sendInitialImages() {
      this.sendSocketNotification('IMMICH_TILES_DATA', {
        images: [{ src: '/MMM-ImmichTileSlideShow/placeholder.svg' }]
      });
    },
    sendSocketNotification(notification, payload) {
      notifications.push({ notification, payload });
    }
  };
  const config = {
    immich: [{
      url: 'http://immich',
      apiKey: 'test-key',
      source: 'album',
      albumIds: [],
      albumNames: [],
      sort: 'none',
      sortDesc: false
    }],
    activeImmich: 0,
    albumRotation: {
      enabled: true,
      intervalMinutes: 60,
      alignToHour: true,
      albums: ['Album'],
      patterns: []
    },
    cache: { enabled: false },
    videos: { enabled: true },
    imageExtensions: ['jpg'],
    videoExtensions: ['mp4'],
    performance: {},
    debug: false
  };

  await nodeHelper.socketNotificationReceived.call(context, 'IMMICH_TILES_REGISTER', { config });

  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].payload.images[0].src, '/MMM-ImmichTileSlideShow/placeholder.svg');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 5 * 60 * 1000);

  await timers[0].callback();

  assert.equal(initCalls, 2);
  assert.equal(notifications.length, 2);
  assert.equal(notifications[1].payload.images[0].src, '/preview/asset-1');
  assert.equal(context._initialLoadRetryTimer, null);
});

test('lists all Immich albums alphabetically for the picker', async (t) => {
  const keys = ['init', 'getAlbumNameToIdMap', 'debugOn'];
  const originals = Object.fromEntries(keys.map((key) => [key, immichApi[key]]));
  t.after(() => {
    for (const key of keys) immichApi[key] = originals[key];
  });

  immichApi.init = async () => {};
  immichApi.getAlbumNameToIdMap = async () => new Map([
    ['Zeta', 'album-z'],
    ['Alpha', 'album-a'],
    ['Bravo', 'album-b']
  ]);
  const notifications = [];
  const context = {
    config: {
      immich: [{ url: 'http://immich', apiKey: 'test-key', source: 'album' }],
      activeImmich: 0,
      debug: false
    },
    expressApp: {},
    sendSocketNotification(notification, payload) {
      notifications.push({ notification, payload });
    }
  };

  await nodeHelper.socketNotificationReceived.call(context, 'IMMICH_TILES_GET_ALBUMS', { requestId: 7 });

  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].notification, 'IMMICH_TILES_ALBUMS');
  assert.equal(notifications[0].payload.requestId, 7);
  assert.deepEqual(notifications[0].payload.albums.map((album) => album.name), ['Alpha', 'Bravo', 'Zeta']);
});

test('resumes configured rotation one hour after manual selection and can resume sooner', async (t) => {
  const keys = [
    'init',
    'getAlbumNameToIdMap',
    'getAlbumAssetsForAlbumIds',
    'getImageLink',
    'getVideoLink',
    'previewCache',
    'videoCache',
    'preferThumbnail',
    'debugOn'
  ];
  const originals = Object.fromEntries(keys.map((key) => [key, immichApi[key]]));
  t.after(() => {
    for (const key of keys) immichApi[key] = originals[key];
  });

  const assets = [{
    id: 'asset-1',
    type: 'IMAGE',
    originalFileName: 'photo.jpg',
    updatedAt: 'version-1'
  }];
  immichApi.init = async () => {};
  immichApi.getAlbumNameToIdMap = async () => new Map([
    ['Selected album', 'album-1'],
    ['Another album', 'album-2']
  ]);
  immichApi.getAlbumAssetsForAlbumIds = async (_albumIds, { onPage }) => {
    onPage(assets);
    return assets;
  };
  immichApi.getImageLink = (id) => `/preview/${id}`;
  immichApi.getVideoLink = (id) => `/video/${id}`;
  immichApi.previewCache = null;
  immichApi.videoCache = null;
  immichApi.preferThumbnail = false;

  const notifications = [];
  const context = {
    config: {
      immich: [{
        url: 'http://immich',
        apiKey: 'test-key',
        source: 'album',
        albumIds: [],
        albumNames: [],
        sort: 'none',
        sortDesc: false
      }],
      activeImmich: 0,
      albumRotation: {
        enabled: true,
        intervalMinutes: 60,
        alignToHour: false,
        albums: ['Selected album'],
        patterns: []
      },
      cache: { enabled: false },
      videos: { enabled: true },
      imageExtensions: ['jpg'],
      videoExtensions: ['mp4'],
      performance: {},
      debug: false
    },
    expressApp: {},
    _albumRotationTimer: setTimeout(() => {}, 10000),
    _albumRotationState: { currentIndex: 0 },
    sendSocketNotification(notification, payload) {
      notifications.push({ notification, payload });
    }
  };
  const rotationTimer = context._albumRotationTimer;
  const manualTimers = [];
  t.after(() => {
    clearTimeout(rotationTimer);
    for (const timer of manualTimers) clearTimeout(timer.handle);
  });

  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (callback, delay, ...args) => {
    const handle = originalSetTimeout(callback, delay, ...args);
    if (delay === 60 * 60 * 1000) manualTimers.push({ callback, delay, handle });
    return handle;
  };
  try {
    await nodeHelper.socketNotificationReceived.call(context, 'IMMICH_TILES_SELECT_ALBUM', {
      requestId: 11,
      albumId: 'album-1'
    });
    await nodeHelper.socketNotificationReceived.call(context, 'IMMICH_TILES_SELECT_ALBUM', {
      requestId: 13,
      albumId: 'album-2'
    });
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.equal(context._albumRotationTimer, null);
  assert.equal(context._albumRotationState, null);
  const manualData = notifications.find((item) =>
    item.notification === 'IMMICH_TILES_DATA' && item.payload.requestId === 11);
  assert.equal(manualData.payload.albumName, 'Selected album');
  assert.equal(notifications.some((item) =>
    item.notification === 'IMMICH_TILES_ALBUM_SELECTION_DONE' && item.payload.requestId === 11), true);

  const nextManualData = notifications.find((item) =>
    item.notification === 'IMMICH_TILES_DATA' && item.payload.requestId === 13);
  assert.equal(nextManualData.payload.albumName, 'Another album');
  assert.equal(manualTimers.length, 2);
  assert.equal(manualTimers[0].delay, 60 * 60 * 1000);
  assert.equal(manualTimers[1].delay, 60 * 60 * 1000);
  assert.equal(context._manualAlbumResumeTimer, manualTimers[1].handle);

  clearTimeout(manualTimers[1].handle);
  await manualTimers[1].callback();
  const automaticData = notifications.filter((item) =>
    item.notification === 'IMMICH_TILES_DATA' && item.payload.requestId === 13).at(-1);
  assert.equal(automaticData.payload.albumName, 'Selected album');
  assert.equal(context._manualAlbumResumeTimer, null);

  await nodeHelper.socketNotificationReceived.call(context, 'IMMICH_TILES_RESUME_ALBUM_ROTATION', {
    requestId: 14
  });

  const rotationData = notifications.find((item) =>
    item.notification === 'IMMICH_TILES_DATA' && item.payload.requestId === 14);
  assert.equal(rotationData.payload.albumName, 'Selected album');
  assert.equal(notifications.some((item) =>
    item.notification === 'IMMICH_TILES_ALBUM_SELECTION_DONE' && item.payload.requestId === 14), true);
});

test('waits for the initial album cache before sending tiles to the frontend', async (t) => {
  const keys = [
    'init',
    'getAlbumNameToIdMap',
    'getAlbumAssetsForAlbumIds',
    'prefetchTiles',
    'getImageLink',
    'getVideoLink',
    'previewCache',
    'videoCache'
  ];
  const originals = Object.fromEntries(keys.map((key) => [key, immichApi[key]]));
  t.after(() => {
    for (const key of keys) immichApi[key] = originals[key];
  });

  let releaseCache;
  let reportPrefetchStarted;
  const cacheGate = new Promise((resolve) => {
    releaseCache = resolve;
  });
  const prefetchStarted = new Promise((resolve) => {
    reportPrefetchStarted = resolve;
  });
  const assets = [{
    id: 'video-1',
    type: 'VIDEO',
    originalFileName: 'clip.mp4',
    updatedAt: 'version-1'
  }];
  immichApi.init = async () => {};
  immichApi.getAlbumNameToIdMap = async () => new Map([['Album', 'album-1']]);
  immichApi.getAlbumAssetsForAlbumIds = async (_albumIds, { onPage }) => {
    onPage(assets);
    return assets;
  };
  immichApi.prefetchTiles = () => {
    reportPrefetchStarted();
    return cacheGate;
  };
  immichApi.getImageLink = () => '/poster';
  immichApi.getVideoLink = () => '/video';
  immichApi.previewCache = { setProtectedAssets() {} };
  immichApi.videoCache = { setProtectedAssets() {} };

  const notifications = [];
  const context = {
    config: {
      immich: [{
        url: 'http://immich',
        apiKey: 'test-key',
        source: 'album',
        albumIds: ['album-1'],
        albumNames: [],
        sort: 'none',
        sortDesc: false
      }],
      activeImmich: 0,
      cache: { enabled: true },
      videos: { enabled: true },
      imageExtensions: [],
      videoExtensions: ['mp4'],
      debug: false
    },
    expressApp: {},
    sendSocketNotification(notification, payload) {
      notifications.push({ notification, payload });
    }
  };

  const loading = nodeHelper._loadFromImmich(context);
  await prefetchStarted;
  assert.equal(notifications.length, 0);

  releaseCache({
    requested: 1,
    cached: 1,
    failed: 0,
    videosRequested: 1,
    videosCached: 1,
    videosFailed: 0
  });
  const tiles = await loading;

  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].notification, 'IMMICH_TILES_DATA');
  assert.equal(notifications[0].payload.images[0].kind, 'video');
  assert.equal(tiles.length, 1);
});

test('shows initial album photos while deferring videos until their cache is ready', async (t) => {
  const keys = [
    'init',
    'getAlbumNameToIdMap',
    'getAlbumAssetsForAlbumIds',
    'prefetchTiles',
    'getImageLink',
    'getVideoLink',
    'previewCache',
    'videoCache'
  ];
  const originals = Object.fromEntries(keys.map((key) => [key, immichApi[key]]));
  t.after(() => {
    for (const key of keys) immichApi[key] = originals[key];
  });

  let releaseVideoCache;
  let reportVideoPrefetchStarted;
  let reportVideoSent;
  const videoCacheGate = new Promise((resolve) => {
    releaseVideoCache = resolve;
  });
  const videoPrefetchStarted = new Promise((resolve) => {
    reportVideoPrefetchStarted = resolve;
  });
  const videoSent = new Promise((resolve) => {
    reportVideoSent = resolve;
  });
  const assets = [
    {
      id: 'photo-1',
      type: 'IMAGE',
      originalFileName: 'photo.jpg',
      updatedAt: 'photo-version'
    },
    {
      id: 'video-1',
      type: 'VIDEO',
      originalFileName: 'clip.mp4',
      updatedAt: 'video-version'
    }
  ];
  immichApi.init = async () => {};
  immichApi.getAlbumNameToIdMap = async () => new Map([['Album', 'album-1']]);
  immichApi.getAlbumAssetsForAlbumIds = async (_albumIds, { onPage }) => {
    onPage(assets);
    return assets;
  };
  immichApi.prefetchTiles = (tiles) => {
    if (tiles[0].kind === 'video') {
      reportVideoPrefetchStarted();
      return videoCacheGate;
    }
    return Promise.resolve({
      requested: tiles.length,
      cached: tiles.length,
      failed: 0,
      videosRequested: 0,
      videosCached: 0,
      videosFailed: 0
    });
  };
  immichApi.getImageLink = () => '/preview';
  immichApi.getVideoLink = () => '/video';
  immichApi.previewCache = { setProtectedAssets() {} };
  immichApi.videoCache = { setProtectedAssets() {} };

  const notifications = [];
  const context = {
    config: {
      immich: [{
        url: 'http://immich',
        apiKey: 'test-key',
        source: 'album',
        albumIds: ['album-1'],
        albumNames: [],
        sort: 'none',
        sortDesc: false
      }],
      activeImmich: 0,
      cache: { enabled: true },
      videos: { enabled: true },
      imageExtensions: ['jpg'],
      videoExtensions: ['mp4'],
      debug: false
    },
    expressApp: {},
    sendSocketNotification(notification, payload) {
      notifications.push({ notification, payload });
      if (notification === 'IMMICH_TILES_APPEND') reportVideoSent();
    }
  };

  const loading = nodeHelper._loadFromImmich(context, {
    waitForCache: false,
    deferVideoTilesUntilCached: true
  });
  await videoPrefetchStarted;
  const tiles = await loading;

  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].notification, 'IMMICH_TILES_DATA');
  assert.deepEqual(notifications[0].payload.images.map((tile) => tile.kind), ['image', 'image']);
  assert.equal(notifications[0].payload.images[1].videoPending, true);
  assert.equal(notifications[0].payload.images[1].src, '/preview');
  assert.deepEqual(tiles.map((tile) => tile.kind), ['image', 'video']);

  releaseVideoCache({
    requested: 1,
    cached: 1,
    failed: 0,
    videosRequested: 1,
    videosCached: 1,
    videosFailed: 0
  });
  await videoSent;

  assert.equal(notifications.length, 2);
  assert.equal(notifications[1].notification, 'IMMICH_TILES_APPEND');
  assert.deepEqual(notifications[1].payload.images.map((tile) => tile.kind), ['video']);
});

test('marks appended random-sort album pages for insertion into the unseen pool', async (t) => {
  const keys = [
    'init',
    'getAlbumAssetsForAlbumIds',
    'getImageLink',
    'getVideoLink',
    'previewCache',
    'videoCache',
    'debugOn'
  ];
  const originals = Object.fromEntries(keys.map((key) => [key, immichApi[key]]));
  t.after(() => {
    for (const key of keys) immichApi[key] = originals[key];
  });

  const assets = [
    { id: 'asset-1', type: 'IMAGE', originalFileName: 'one.jpg' },
    { id: 'asset-2', type: 'IMAGE', originalFileName: 'two.jpg' }
  ];
  immichApi.init = async () => {};
  immichApi.getAlbumAssetsForAlbumIds = async (_albumIds, { onPage }) => {
    onPage([assets[0]]);
    onPage([assets[1]]);
    return assets;
  };
  immichApi.getImageLink = (id) => `/preview/${id}`;
  immichApi.getVideoLink = (id) => `/video/${id}`;
  immichApi.previewCache = null;
  immichApi.videoCache = null;

  const notifications = [];
  const context = {
    config: {
      immich: [{
        url: 'http://immich',
        apiKey: 'test-key',
        source: 'album',
        albumIds: ['album-1', 'album-2'],
        albumNames: [],
        sort: 'random',
        sortDesc: false
      }],
      activeImmich: 0,
      cache: { enabled: false },
      videos: { enabled: false },
      imageExtensions: ['jpg'],
      videoExtensions: [],
      debug: false
    },
    expressApp: {},
    sendSocketNotification(notification, payload) {
      notifications.push({ notification, payload });
    }
  };

  await nodeHelper._loadFromImmich(context);

  assert.deepEqual(notifications.map((item) => item.notification), [
    'IMMICH_TILES_DATA',
    'IMMICH_TILES_APPEND'
  ]);
  assert.equal(notifications[0].payload.shuffle, undefined);
  assert.equal(notifications[1].payload.shuffle, true);
});
