# Gleisblick – Live-Zugkarte

Installierbare Web-App mit einer Live-Karte der Züge in Deutschland:
Suche nach Zugnummer, Zuglauf mit Gleisen und Verspätungen, Abfahrtstafeln,
OpenRailwayMap-Ebenen und Links zu bahn.expert.

Positionen werden aus Fahrplan und Echtzeit-Verspätung berechnet (keine GPS-Daten).

## Funktionen

- Live-Karte mit Fahrtrichtung, Filter nach Zugart und „nur verspätete Züge“ (ab +5 / +15)
- Suche nach Zugnummer („ICE 597“, „4172“), Linie („RE30“), Bahnhof, RIL100-Kürzel („FF“) oder EVA-Nummer
- RIL100-Kürzel in Bahnhofstafel und Zuglauf
- Zuglauf mit Gleisen, Gleiswechseln, Ausfällen, Ankunft am Ziel und Tempo im Abschnitt
- „Folgen“: Karte bleibt am Zug, Bildschirm bleibt an (abschaltbar)
- Bahnhöfe auf der Karte ab Zoom 12, Abfahrts- und Ankunftstafel mit Filter
- Nächster Bahnhof zum eigenen Standort
- Zugliste mit Pünktlichkeitsquote (Zahl der Züge oben links antippen)
- Favoriten für Züge und Bahnhöfe, teilbare Links (`#zug=ICE%20597`, `#bf=<Bahnhof>`)
- OpenRailwayMap-Ebenen, Grundkarte Auto/Hell/Dunkel/OSM (ohne API-Schlüssel)
- Installierbar, startet ohne Netz, meldet neue Versionen

## Aufbau

```
wrangler.toml          Cloudflare-Konfiguration (Dateien aus dem Hauptordner)
.assetsignore          Dateien, die nicht veröffentlicht werden
index.html             die App
sw.js                  Service Worker (Offline-Start, Update-Hinweis)
manifest.webmanifest   App-Angaben
ril100.json            RIL100-Kürzel mit EVA-Nummer und Lage (wird bei Bedarf geladen)
_headers               Sicherheits-Header für Cloudflare
*.png, favicon.svg     App-Symbole
```

Es gibt keinen Worker-Code und keine Datenbank. Statische Dateien sind bei Cloudflare
kostenlos und ohne Abruf-Limit.

## Online stellen

1. Öffentliches GitHub-Repo (Transitous lässt nur Open-Source-Projekte zu, Lizenz: `LICENSE`).
2. In Cloudflare unter **Workers & Pages** das Repo importieren. Build-Befehl leer,
   Deploy-Befehl `npx wrangler deploy`. Jede Änderung auf GitHub löst einen neuen Build aus.
3. In `index.html` bei `const KONTAKT = '';` eine E-Mail-Adresse oder Webseite eintragen.
   Transitous verlangt bei Browser-Apps eine Kontaktangabe auf der Seite.

## Kartenhintergrund und CARTO-Schlüssel (optional)

Ohne Einstellung nutzt die App die Karte von OpenStreetMap, für „Hell“ und „Dunkel“ per Filter angepasst.
Dafür ist kein Schlüssel nötig.

Wer lieber die CARTO-Karten (Positron/Dark Matter) möchte: unter https://carto.com/basemaps/apikey einen
kostenlosen Schlüssel anfordern und in `index.html` bei `const CARTO_KEY = '';` eintragen.
Ohne Schlüssel zeigt CARTO den Hinweis „API key required“ auf der Karte. Der Schlüssel steht sichtbar im
Seitenquelltext – das ist bei Kartenschlüsseln so üblich. Am besten ihn bei CARTO auf die eigene Adresse
(z. B. `train-radar.<name>.workers.dev`) beschränken.

## Als App installieren

- **Android (Chrome):** Ebenen-Knopf → „App installieren“, oder Browsermenü ⋮ → „App installieren“.
- **iPhone (Safari):** Teilen → „Zum Home-Bildschirm“.
- **Computer (Chrome/Edge):** Installieren-Symbol rechts in der Adressleiste.

Die App startet dann ohne Browserleiste, hat ein eigenes Symbol und öffnet sich auch ohne Netz
(dann ohne Live-Daten). Langes Drücken auf das Symbol bietet „Zug suchen“ an (Android).

## Updates

Änderung auf GitHub speichern → Cloudflare baut automatisch neu.
Damit installierte Apps „Neue Version verfügbar“ anzeigen, in `sw.js` die `VERSION`
hochzählen (z. B. `1.1.0` → `1.1.1`).

## Datenquellen und Lizenzen

- Zugdaten: [Transitous](https://transitous.org/) (MOTIS), [Datenquellen](https://transitous.org/sources/).
  Nur nicht-kommerzielle Nutzung, Quelle muss sichtbar verlinkt sein (ist in der App enthalten).
- Gleiskarte: [OpenRailwayMap](https://www.openrailwaymap.org/), CC-BY-SA 2.0
- Grundkarte: © OpenStreetMap-Mitwirkende (mit CARTO-Schlüssel zusätzlich © CARTO)
- RIL100-Kürzel (`ril100.json`): Stationsdaten der DB Station&Service AG, CC BY 4.0,
  aufbereitet von [Travel::Status::DE::IRIS](https://github.com/derf/Travel-Status-DE-IRIS)
- Kartenbibliothek: [Leaflet](https://leafletjs.com/) (BSD-2-Clause), geladen von cdnjs
- Details und Wagenreihung: Links zu [bahn.expert](https://bahn.expert/) (unabhängiges Projekt)

Gleisblick ist kein Angebot der Deutschen Bahn.
