# Gleisblick – Live-Zugkarte

Installierbare Web-App mit einer Live-Karte der Züge in Deutschland:
Suche nach Zugnummer, Zuglauf mit Gleisen und Verspätungen, Abfahrtstafeln,
OpenRailwayMap-Ebenen und Links zu bahn.expert.

Positionen werden aus Fahrplan und Echtzeit-Verspätung berechnet (keine GPS-Daten).

## Funktionen

- Live-Karte mit Fahrtrichtung, Filter nach Zugart und „nur verspätete Züge“ (ab +5 / +15)
- Aktualisieren-Knopf neben der Zugzahl (am Computer Taste R) lädt Karte, offenen Zug und Bahnhofstafel sofort neu
  und meldet, wenn sich die Verspätung des offenen Zuges geändert hat; automatisch alle 30 s, jede Minute oder
  alle 2 Min (Ebenen → Live-Daten), beim Zurückkehren in die App sofort. Züge ohne Echtzeit erscheinen blass.
- Position von Hand korrigieren („Korrigieren“ im Zugfenster), wenn Echtzeit oder Fahrplan hinterherhängen:
  „Fährt gerade an mir vorbei“ (Standort), auf die Strecke tippen, „steht da“ / „fährt ab“ an einem Halt oder
  ±1 Min. Die Karte rechnet von dort weiter, auch der Wecker. Die Korrektur passt sich neuer Echtzeit an und
  verschwindet von selbst, wenn die Echtzeit aufholt. Gilt nur auf dem eigenen Gerät; korrigierte Züge haben
  einen gestrichelten Ring.
- Suche nach Zugnummer („ICE 597“, „4172“), Linie („RE30“), Bahnhof, RIL100-Kürzel („FF“) oder EVA-Nummer
- RIL100-Kürzel in Bahnhofstafel und Zuglauf
- Zuglauf mit Gleisen, Gleiswechseln, Ausfällen und Ankunft am Ziel
- Live-Tempo (geschätzt): anfahren – fahren – bremsen zwischen zwei Halten, im Zugfenster und an der Karte
- „Lage auf der Strecke“: wo Verspätung entstanden ist oder aufgeholt wird, längere Halte, verspätete Züge
  in der Nähe, Meldungen der Verkehrsunternehmen – mit DB-Schlüssel zusätzlich die Verspätungsgründe der DB
  („Verspätung eines vorausfahrenden Zuges“, „Technische Störung am Zug“ …), Störungen, Umleitungen und Zughinweise
- Fahrzeug: Symbolbild je Zugart (ICE, IC, Regio, S-Bahn, Tram), Zugnummer, Betreiber, Link zur Wagenreihung
- „Folgen“: Karte bleibt am Zug, Bildschirm bleibt an (abschaltbar)
- Bahnhöfe auf der Karte ab Zoom 12, Abfahrts- und Ankunftstafel mit Filter
- Nächster Bahnhof zum eigenen Standort
- Zugliste mit Pünktlichkeitsquote (Zahl der Züge oben links antippen)
- Favoriten für Züge und Bahnhöfe, teilbare Links (`#zug=ICE%20597`, `#bf=<Bahnhof>`)
- OpenRailwayMap-Ebenen, Grundkarte Auto/Hell/Dunkel/OSM (ohne API-Schlüssel)
- Signal oder Gleis antippen (ab Zoom 14): Bauart, Kennung, Tempo, Strecke aus OpenStreetMap
- Träwelling (optional): einchecken aus der Zugansicht oder direkt aus der Abfahrtstafel, Ausstieg ändern,
  Check-in löschen, aktueller Check-in oben links und auf der Karte
- Anschlüsse am Ziel: unter deinem Ausstieg die nächsten Abfahrten mit Umsteigezeit (knapp / passt / weg)
- Ausstiegs-Erinnerung („Wecker“): vibriert und meldet sich kurz vor dem Halt, nach einem Check-in automatisch,
  mit Web-Push auch bei geschlossener App
- Abfahrtstafel im Vollbild (Zugzielanzeiger-Ansicht) mit Filter nach Zugart und Gleis
- Freunde auf der Karte: Leute, denen du bei Träwelling folgst, mit Profilbild an ihrem Zug
- Statistik (Fahrten, Kilometer, Stunden, Pünktlichkeit, pro Monat, Lieblingsbahnhöfe und -linien, Rekorde)
  und „Meine Strecken“ als Linien auf der Karte
- Verbindungssuche A → B mit Echtzeit (Transitous-Routing): Start/Ziel per Bahnhof oder Standort, Abfahrt oder
  Ankunft, „Nur Züge“ oder „Nahverkehr“ (z. B. Deutschlandticket), mehr Umsteigezeit; aus jeder Teilstrecke
  Zug ansehen, einchecken oder Wecker stellen; Route auf der Karte
- Jahresrückblick als Story mit Zeichnungen und Vergleichen (Kinofilme, Erdumrundung, Weg zum Mond,
  CO₂-Schätzung nach Umweltbundesamt, Vorjahr) und als Bild zum Teilen
- Installierbar, startet ohne Netz, meldet neue Versionen

## Aufbau

```
wrangler.toml          Cloudflare-Konfiguration (Dateien aus dem Hauptordner + Worker für /api/)
.assetsignore          Dateien, die nicht veröffentlicht werden
worker.js              kleiner Worker: holt Verspätungsgründe bei der DB (nur mit Schlüssel)
index.html             die App
sw.js                  Service Worker (Offline-Start, Update-Hinweis)
manifest.webmanifest   App-Angaben
ril100.json            RIL100-Kürzel mit EVA-Nummer und Lage (wird bei Bedarf geladen)
_headers               Sicherheits-Header für Cloudflare
*.png, favicon.svg     App-Symbole
```

Statische Dateien sind bei Cloudflare kostenlos und ohne Abruf-Limit. Der Worker läuft nur für
Adressen unter `/api/` (Gratis-Tarif: 100.000 Aufrufe pro Tag) und speichert DB-Antworten kurz zwischen.
Ohne DB-Schlüssel antwortet er nur „nicht eingerichtet“, die App funktioniert dann wie bisher.

## Online stellen

1. Öffentliches GitHub-Repo (Transitous lässt nur Open-Source-Projekte zu, Lizenz: `LICENSE`).
2. In Cloudflare unter **Workers & Pages** das Repo importieren. Build-Befehl leer,
   Deploy-Befehl `npx wrangler deploy`. Jede Änderung auf GitHub löst einen neuen Build aus.
3. In `index.html` bei `const KONTAKT = '';` eine E-Mail-Adresse oder Webseite eintragen.
   Transitous verlangt bei Browser-Apps eine Kontaktangabe auf der Seite.

## Verspätungsgründe der DB (optional, kostenlos)

Die Gründe kommen aus der offiziellen **OpenBoards-API** der Deutschen Bahn (CC BY 4.0).
Sie löst die frühere Timetables-API ab, die laut DB etwa Mitte 2027 abgeschaltet wird.
Der Schlüssel liegt als Geheimnis in Cloudflare und ist im Browser nie sichtbar.

1. Auf https://developers.deutschebahn.com ein kostenloses Konto anlegen.
2. Unter **Anwendungen** eine neue Anwendung erstellen (Name z. B. „Train-Radar“).
   **Client ID** und **API Key** notieren.
3. Im API-Katalog **OpenBoards** öffnen (nicht „Timetables“), **Abonnieren** und die Anwendung
   auswählen (kostenloser Plan „Free“, 10 Abfragen pro Sekunde).
4. In Cloudflare: **Workers & Pages → train-radar → Einstellungen → Variablen und Geheimnisse →
   Hinzufügen**, Typ **Secret**:
   - `DB_CLIENT_ID` = Client ID
   - `DB_API_KEY` = API Key
   Speichern und bereitstellen.
5. App neu laden. Unter Ebenen → „Über die Daten“ steht dann „eingerichtet und aktiv“.

Pro geöffnetem Zug fragt der Worker die Abfahrtstafel (bei Endhalten die Ankunftstafel) des nächsten
Halts für etwa 95 Minuten ab. Dieselbe Tafel wird höchstens alle 45 Sekunden neu geladen.

## Träwelling verbinden (optional)

Mit einem Träwelling-Konto kannst du direkt aus Gleisblick einchecken. Die Fahrt erscheint sofort in
Träwelling und in allen anderen Apps, die du dort nutzt (z. B. Traewelldroid). Dein aktueller Check-in
wird oben links als rotes Feld angezeigt und auf der Karte mit einem roten Ring markiert.

1. Auf https://traewelling.de anmelden und **Einstellungen → Deine Anwendungen** öffnen
   (https://traewelling.de/settings/applications). Eine neue Anwendung anlegen:
   - Name: z. B. `Train-Radar`
   - Weiterleitungs-URL: `https://<deine-adresse>/api/tw/callback`
     (die genaue Adresse steht in der App unter Ebenen → Träwelling, solange nichts eingerichtet ist)
   - **Vertraulich** einschalten
   Nach dem Speichern **Client-ID** und **Client-Secret** notieren. Das Secret wird nur einmal angezeigt.
2. In Cloudflare: **Workers & Pages → train-radar → Einstellungen → Variablen und Geheimnisse →
   Hinzufügen**, Typ **Secret**:
   - `TW_CLIENT_ID` = Client-ID
   - `TW_CLIENT_SECRET` = Client-Secret
   Speichern und bereitstellen.
3. App neu laden, Ebenen → Träwelling → **Mit Träwelling verbinden**. Du landest bei traewelling.de,
   bestätigst den Zugriff und kommst zurück.

Gleisblick fragt nur die Rechte `read-statuses` (Check-ins lesen, auch die der Leute, denen du folgst),
`write-statuses` (einchecken, Ausstieg ändern, löschen) und `read-statistics` (Statistik, Strecken, Rückblick).
Wer schon vor Version 1.8 verbunden war, verbindet sich für Statistik und Rückblick einmal neu.
Die Tokens liegen AES-verschlüsselt in HttpOnly-Cookies, die nur der Worker lesen kann.
Trennen geht in der App (Ebenen → Träwelling → Trennen) oder bei Träwelling unter
Einstellungen → Dienste & Sicherheit.

Träwelling bezeichnet seine API v1 als noch nicht offiziell freigegeben, Felder können sich ändern.
Ändert sich etwas, steht es im API-Changelog: https://github.com/Traewelling/traewelling/blob/develop/API_CHANGELOG.md

## Ausstiegs-Erinnerung bei geschlossener App (Web-Push)

Damit die Erinnerung auch kommt, wenn Gleisblick geschlossen ist, nutzt der Worker ein Durable Object
(„Wecker“). Es ist im kostenlosen Workers-Tarif enthalten und in `wrangler.toml` schon eingetragen.
Schlüssel oder Secrets braucht es nicht: Den VAPID-Schlüssel für Web-Push erzeugt der Worker beim ersten
Aufruf selbst.

Ablauf: Die App meldet Zug, Halt und Vorlaufzeit an den Worker. Der Wecker prüft vor der Ankunft
regelmäßig die Echtzeit bei Transitous und schickt zur richtigen Zeit eine leere Push-Nachricht. Den Text
holt der Service Worker dann beim eigenen Worker ab und zeigt die Benachrichtigung.

- Android (Chrome, Edge, Firefox): klappt auch bei geschlossener App.
- iPhone/iPad: nur, wenn Gleisblick auf dem Home-Bildschirm installiert ist (ab iOS 16.4).
- Benachrichtigungen erlauben: Ebenen → Ausstiegs-Erinnerung → „Benachrichtigungen erlauben“, oder beim
  ersten Stellen eines Weckers.
- Ohne Erlaubnis klingelt der Wecker nur, solange die App geöffnet ist.

## Was nicht geht: Baureihe des Zuges

Welche Baureihe (z. B. ICE 4 / BR 412) gerade fährt, steht in keiner offenen oder offiziellen
Schnittstelle. Die App zeigt deshalb ein gezeichnetes Symbolbild je Zugart und verlinkt die
Wagenreihung bei bahn.expert.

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
hochzählen (z. B. `2.0.0` → `2.0.1`).

## Datenquellen und Lizenzen

- Zugdaten: [Transitous](https://transitous.org/) (MOTIS), [Datenquellen](https://transitous.org/sources/).
  Nur nicht-kommerzielle Nutzung, Quelle muss sichtbar verlinkt sein (ist in der App enthalten).
- Gleiskarte: [OpenRailwayMap](https://www.openrailwaymap.org/), CC-BY-SA 2.0
- Grundkarte: © OpenStreetMap-Mitwirkende (mit CARTO-Schlüssel zusätzlich © CARTO)
- RIL100-Kürzel (`ril100.json`): Stationsdaten der DB Station&Service AG, CC BY 4.0,
  aufbereitet von [Travel::Status::DE::IRIS](https://github.com/derf/Travel-Status-DE-IRIS)
- Kartenbibliothek: [Leaflet](https://leafletjs.com/) (BSD-2-Clause), geladen von cdnjs
- Verspätungsgründe, Störungs- und Zughinweise (optional): Deutsche Bahn, OpenBoards API, CC BY 4.0.
- Check-ins, Freunde, Statistik, Strecken (optional): Träwelling (traewelling.de), über die eigene Träwelling-Anwendung.
- CO₂-Schätzung im Jahresrückblick: Durchschnittswerte des Umweltbundesamts, TREMOD 6.71B (10/2025), Bezugsjahr 2024.
- Signal- und Streckendaten beim Antippen der Gleiskarte: © OpenStreetMap-Mitwirkende (ODbL), abgefragt über den eigenen Worker (`/api/osm/rail`) bei der Overpass API (overpass-api.de), ersatzweise overpass.private.coffee oder die OpenStreetMap-API (api.openstreetmap.org); Ergebnisse einen Tag im Cloudflare-Zwischenspeicher. Klappt das nicht, fragt die App direkt vom Gerät aus bei overpass-api.de. Es wird nur die angetippte Koordinate gesendet.
- Details und Wagenreihung: Links zu [bahn.expert](https://bahn.expert/) (unabhängiges Projekt)

Gleisblick ist kein Angebot der Deutschen Bahn.
