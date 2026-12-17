<img src="extension/icons/icon.svg" width="88" alt="">

# T3 Browser Use

[English](README.md) · **Deutsch**

Dein Coding-Agent arbeitet in **deinem eigenen Chrome**: dort, wo du angemeldet bist, mit deinen
Tabs, Cookies und Erweiterungen. Er arbeitet im Hintergrund. Chrome springt nicht nach vorn, dein
Tab bleibt, wo er ist, und du tippst einfach weiter.

Gemacht für [T3 Code](https://github.com/pingdotgg/t3code); läuft mit jedem MCP-Programm (Claude
Code, Codex, Cursor und andere).

> **Inoffiziell.** Ein unabhängiges Open-Source-Projekt, nicht mit T3 Tools, Inc. verbunden, nicht von dort unterstützt oder gepflegt.

[![Der Agent baut in T3 Code einen Checkout, testet ihn in Chrome, findet den Fehler und behebt ihn](docs/film-de.webp)](https://github.com/edgar-kessler/t3-browser-use/releases/latest/download/t3-browser-use-de.mp4)

[Der ganze Film](https://github.com/edgar-kessler/t3-browser-use/releases/latest/download/t3-browser-use-de.mp4) (45 Sekunden, mit Sprecher; das Projekt darin ist erfunden)

## Was du bekommst

- **Dein echter Browser.** Kein zweites Profil, kein eingebauter Browser, kein neues Anmelden.
- **Im Hintergrund.** Jeder Chat hat seine eigene eingeklappte Tabgruppe mit dem Namen des Chats.
- **Dateien in beide Richtungen.** Der Agent lädt eigene Dateien hoch (Feld, Knopf, Hineinziehen,
  Einfügen), lädt herunter, was du angemeldet herunterladen kannst, und speichert Seiten als PDF
  oder Bild.
- **Meldet sich mit deinen gespeicherten Konten an.** Der Agent fragt, welches Konto, und meldet
  sich damit im Hintergrund an. Das Passwort trägt Chrome ein, in den Antworten an den Agenten
  steht es nie. Nenne den ganzen Namen, wie er gespeichert ist; auflisten darf eine Erweiterung
  deine Konten nicht. Oder du wählst selbst in Chromes Liste, dafür kommt die Seite nach vorn.
- **Viele Schritte in einem Aufruf.** Formular ausfüllen, klicken, warten, nachsehen: ein Aufruf,
  eine Antwort, und die sagt, was sich auf der Seite geändert hat.
- **Gemacht fürs Programmieren.** Der Agent testet, was er gerade gebaut hat: Konsole, Netzwerk mit
  Inhalten, Ladezeiten, CPU-Profil, Handy- und Dunkelansicht, langsames Netz, erfundene Antworten.
- **Schaut sich ab, wie andere es machen.** Das CSS hinter jedem Element, mit Hover-Regeln und
  Keyframes. So baut der Agent eine Komponente oder Animation in deinem Projekt nach.
- **Du entscheidest pro Website.** Sperren, nur lesen oder voller Zugriff. Ohne Regel wirst du
  zuerst gefragt, oder du wählst „Alles erlauben“.
- **Du siehst, was passiert.** Auf der Seite: der Zeiger des Agenten, ein Rahmen, der Name des
  Chats und ein Stopp-Knopf, solange der Agent arbeitet. Ist er fertig, werden Seite und Tabgruppe
  grün.
- **Mehrere Chats gleichzeitig.** Jeder Chat hat seine eigenen Tabs.
- **Hält sich selbst aktuell.** Einmal am Tag, wenn gerade niemand die Browser-Werkzeuge nutzt.
- **Nichts einzurichten.** Kein Schlüssel zum Kopieren. Ein kleines Programm, etwa 1 MB, kein Node.

## Installieren

**1. Das Programm**

```sh
curl -fsSL https://raw.githubusercontent.com/edgar-kessler/t3-browser-use/main/install.sh | sh
```

Alles landet in `~/.t3-browser-use` und wird mit den gefundenen Browsern verbunden (Chrome, Brave,
Edge, Arc, Vivaldi, Chromium). Unter Windows: die Zip-Datei von den
[Releases](https://github.com/edgar-kessler/t3-browser-use/releases) laden, entpacken und
`t3-browser-use.exe setup` starten.

**2. Die Erweiterung**

`chrome://extensions` öffnen, **Entwicklermodus** einschalten, **Entpackte Erweiterung laden**
klicken und `~/.t3-browser-use/extension` wählen.

**3. Dein Agent**

| Agent | So geht es |
| --- | --- |
| T3 Code | Einstellungen → Tools → MCP-Server `t3-browser-use` anlegen, Befehl `~/.t3-browser-use/bin/t3-browser-use`, Argument `mcp` |
| Claude Code | `claude mcp add --scope user t3-browser-use -- ~/.t3-browser-use/bin/t3-browser-use mcp` |
| Codex | `codex mcp add t3-browser-use -- ~/.t3-browser-use/bin/t3-browser-use mcp` |
| Andere | Befehl `~/.t3-browser-use/bin/t3-browser-use`, Argumente `["mcp"]` (voller Pfad) |

Neuen Chat starten und etwas im Browser verlangen: *„Öffne unsere Testseite und prüf, ob die
Anmeldung klappt.“* Wenn etwas fehlt, sagt `t3-browser-use doctor`, was.

## Aktualisieren

Ab Version 0.2.1 fragt das Programm einmal am Tag bei GitHub nach einer neuen Version. Es lädt
sie herunter, vergleicht die Prüfsumme und installiert sie, sobald die Browser-Werkzeuge zehn
Minuten lang nicht benutzt wurden; die Erweiterung lädt sich selbst neu. Über dich und deine
Seiten wird nichts gesendet. Abschalten kannst du das auf der Optionsseite der Erweiterung oder
mit `t3-browser-use update --auto off`, von Hand geht es mit `t3-browser-use update`. Ein schon
offener Chat behält seine alte Werkzeugliste, bis du einen neuen beginnst.

## Rechte

Klick auf das Symbol der Erweiterung, um festzulegen, was Agenten auf Websites ohne Regel dürfen:

| Einstellung | Bedeutung |
| --- | --- |
| **Nachfragen** (Standard) | Beim ersten Mal entscheidest du: Sperren, Nur lesen oder Erlauben. |
| **Nur lesen** | Agenten dürfen jede Website lesen und fragen, bevor sie klicken oder tippen. |
| **Alles erlauben** | Agenten dürfen überall lesen, klicken und tippen. Gesperrtes bleibt gesperrt. |

Freigeben kannst nur du, im Popup oder auf der Optionsseite. Weder ein Agent noch eine Webseite
kann sich selbst etwas erlauben. Mehr dazu: [docs/security.md](docs/security.md) (Englisch).

## Werkzeuge

Sieben Werkzeuge: `open`, `act`, `snapshot`, `screenshot`, `evaluate`, `debug`, `tabs`. Alles, was
ein Agent darüber liest, sind etwa 6.900 Zeichen (rund 1.700 Tokens); Version 0.1 hatte 24
Werkzeuge und 17.600 Zeichen.

```json
{"steps": [
  {"click": "Alle akzeptieren", "optional": true},
  {"fill": {"Vorname": "Ada", "Land": "Deutschland", "Newsletter": true}},
  {"click": "Weiter"},
  {"wait": "Bestellung prüfen"}
]}
```

Dasselbe Bestellformular, ausgefüllt und abgeschickt: mit 0.1 neun Aufrufe und 6.700 Zeichen, mit
0.2 zwei Aufrufe und 2.500 Zeichen. Alle Schritte und die Fehlersuche stehen in der
[englischen Fassung](README.md#tools).

## Gut zu wissen

- **Chromes Hinweisleiste.** Während ein Agent arbeitet, zeigt Chrome „T3 Browser Use hat mit dem
  Debugging dieses Browsers begonnen“. Das gehört zu echten Klicks und Eingaben und verschwindet
  zwei Minuten nach der letzten Aktion.
- **Getestet** unter macOS mit Chrome 158; der komplette Test läuft auch unter Linux. Unter
  Windows wird das Programm automatisch gebaut und getestet, von Hand benutzt hat es dort noch
  niemand. Rückmeldungen sind willkommen.

## Entfernen

```sh
~/.t3-browser-use/bin/t3-browser-use uninstall --all
```

Danach die Erweiterung in `chrome://extensions` und den MCP-Eintrag in deinem Agenten entfernen.

## Dank

Musik im Film: „Between Moments“ von [HoliznaCC0](https://freemusicarchive.org/music/holiznacc0/ivy-vol3/between-moments/)
(CC0). Die Stimme ist mit ElevenLabs gemacht. Die Buchstaben im Symbol stammen aus der
[Montserrat](https://github.com/JulietaUla/Montserrat) (SIL Open Font License).

## Lizenz

MIT oder Apache-2.0, nach deiner Wahl.
