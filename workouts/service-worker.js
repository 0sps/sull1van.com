const CACHE_PREFIX = 'seans-log-';
const CACHE_NAME = 'seans-log-v45-source';
// Keep the service worker focused on the app shell and static configuration.
const NETWORK_FIRST_ASSETS = [
    './index.html',
    './app.html',
    './training-plan-editor.html',
    './progression.html',
    './body.html',
    './data.html',
    './js/workout-auth.js',
    './js/workout-firebase.js',
    './js/workout-history.js',
    './js/config.js',
    './js/config-loader.js',
    './css/base.css',
    './js/navigation.js',
    './js/muscles.js',
    './js/insights.js',
    './js/insights-view.js',
    './js/workout-session.js',
    './js/session-view.js',
    './js/offline.js',
    './css/shell.css',
    './css/session.css',
    './css/offline.css',
    './js/workout-date.js',
    './js/workout-app.js',
    './js/workout-logic.js',
    './js/workout-storage.js',
    './css/workout.css',
    './js/strength.js',
    './js/coach.js',
    './css/coach.css',
    './css/progression.css',
    './css/coach-modal.css',
    './js/records.js',
    './training-plan.json',
    './progression-plan.json',
    './manifest.json'
];
// Resolve paths relative to the worker for both root and /workouts/ deployments.
const NETWORK_FIRST_PATHS = new Set(NETWORK_FIRST_ASSETS.map(asset => new URL(asset, self.location.href).pathname));
const ASSETS_TO_CACHE = [
    ...NETWORK_FIRST_ASSETS,
    './exercises.json', // stamped with the published revision during the production build
    './apple-touch-icon.png'
];
const OPTIONAL_ASSETS = [
    'https://www.gstatic.com/firebasejs/11.2.0/firebase-app.js',
    'https://www.gstatic.com/firebasejs/11.2.0/firebase-auth.js',
    'https://www.gstatic.com/firebasejs/11.2.0/firebase-firestore.js',
    'https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Space+Mono:wght@400;700&display=swap',
    'https://fonts.googleapis.com/css2?family=Bebas+Neue&family=DM+Sans:wght@400;500;600;700&family=Space+Mono:wght@400;700&display=swap'
];

// Install Event - Cache Core Assets
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(async cache => {
            // Activate only once the page and its imported modules are cached together.
            await cache.addAll(ASSETS_TO_CACHE);
            await Promise.allSettled(OPTIONAL_ASSETS.map(url => cache.add(url)));
        })
    );
});

// Activate Event - Clean up old caches and take control of open pages.
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames.map((cacheName) => {
                    if (cacheName.startsWith(CACHE_PREFIX) && cacheName !== CACHE_NAME) {
                        return caches.delete(cacheName);
                    }
                })
            );
        }).then(() => self.clients.claim())
    );
});

// Allow the page to activate a waiting worker immediately (used by the in-app
// "Update" prompt) so users aren't pinned to old code after a deploy.
self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
});

// Fetch Event - Network First for the app shell and versioned configuration,
// Cache First for the remaining static assets.
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // Versioned configuration must see the deployed copy before comparing dates.
    // Fall back to the last service-worker-cached version when offline.
    if (url.origin === self.location.origin && NETWORK_FIRST_PATHS.has(url.pathname)) {
        event.respondWith(
            fetch(event.request)
                .then((response) => {
                    if (response.ok) {
                        // Update cache with new version
                        const responseClone = response.clone();
                        caches.open(CACHE_NAME).then((cache) => {
                            cache.put(event.request, responseClone);
                        });
                    }
                    return response;
                })
                .catch(() => {
                    // Fallback to cache if network fails
                    return caches.match(event.request);
                })
        );
        return;
    }

    // Default: Cache First, fall back to network
    event.respondWith(
        caches.match(event.request)
            .then((response) => {
                if (response) {
                    return response;
                }
                return fetch(event.request);
            })
    );
});
