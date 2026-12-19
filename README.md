# Gleisblick – Live-Zugkarte

Installierbare Web-App mit einer Live-Karte der Züge in Deutschland:
Suche nach Zugnummer, Zuglauf mit Gleisen und Verspätungen, Abfahrtstafeln,
OpenRailwayMap-Ebenen und Links zu bahn.expert.

Positionen werden aus Fahrplan und Echtzeit-Verspätung berechnet (keine GPS-Daten).

## Aufbau

```
wrangler.toml            Cloudflare-Konfiguration (nur statische Dateien)
public/index.html        die App
public/sw.js             Service Worker (Offline-Start, Update-Hinweis)
public/manifest.webmanifest
public/_headers          Sicherheits-Header für Cloudflare
public/*.png, favicon.svg  App-Symbole
```

Es gibt keinen Worker-Code und keine Datenbank. Statische Dateien sind bei Cloudflare
kostenlos und ohne Abruf-Limit.

## Online stellen (wie bei PlanogrammOS)

1. Auf GitHub ein **öffentliches** Repository anlegen, z. B. `gleisblick`.
   Öffentlich deshalb, weil Transitous nur Open-Source-Projekte zulässt (Lizenz: `LICENSE`).
2. Alle Dateien hochladen und dabei den Ordner `public/` beibehalten.
   Am einfachsten am Computer: entpackten Ordnerinhalt per Drag & Drop auf „Upload files“ ziehen.
3. In Cloudflare unter **Workers & Pages** ein neues Projekt anlegen und das GitHub-Repo
   importieren – genauso wie bei PlanogrammOS. Build-Befehl leer lassen,
   Deploy-Befehl `npx wrangler deploy`.
4. Nach dem ersten Build läuft die App unter `https://gleisblick.<dein-name>.workers.dev`.
   Eine eigene Domain kannst du in Cloudflare unter „Domains & Routes“ ergänzen.
5. In `public/index.html` bei `const KONTAKT = '';` eine E-Mail-Adresse oder Webseite eintragen.
   Transitous verlangt bei Browser-Apps eine Kontaktangabe auf der Seite.

## Als App installieren

- **Android (Chrome):** Ebenen-Knopf → „App installieren“, oder Browsermenü ⋮ → „App installieren“.
- **iPhone (Safari):** Teilen → „Zum Home-Bildschirm“.
- **Computer (Chrome/Edge):** Installieren-Symbol rechts in der Adressleiste.

Die App startet dann ohne Browserleiste, hat ein eigenes Symbol und öffnet sich auch ohne Netz
(dann ohne Live-Daten). Langes Drücken auf das Symbol bietet „Zug suchen“ an (Android).

## Updates

Änderung auf GitHub speichern → Cloudflare baut automatisch neu.
Damit installierte Apps „Neue Version verfügbar“ anzeigen, in `public/sw.js` die `VERSION`
hochzählen (z. B. `1.0.0` → `1.0.1`).

## Datenquellen und Lizenzen

- Zugdaten: [Transitous](https://transitous.org/) (MOTIS), [Datenquellen](https://transitous.org/sources/).
  Nur nicht-kommerzielle Nutzung, Quelle muss sichtbar verlinkt sein (ist in der App enthalten).
- Gleiskarte: [OpenRailwayMap](https://www.openrailwaymap.org/), CC-BY-SA 2.0
- Grundkarte: © OpenStreetMap-Mitwirkende, © CARTO
- Kartenbibliothek: [Leaflet](https://leafletjs.com/) (BSD-2-Clause), geladen von cdnjs
- Details und Wagenreihung: Links zu [bahn.expert](https://bahn.expert/) (unabhängiges Projekt)

Gleisblick ist kein Angebot der Deutschen Bahn.
