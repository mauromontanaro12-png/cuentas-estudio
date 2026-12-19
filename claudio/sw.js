// Claudio se mudó a /claudio-app/. Este service worker se da de baja solo.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.registration.unregister()));
