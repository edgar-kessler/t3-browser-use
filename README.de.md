<img src="extension/icons/icon.svg" width="88" alt="">

# T3 Browser Use

[English](README.md) · **Deutsch**

Dein Coding-Agent arbeitet in **deinem eigenen Chrome**: dort, wo du angemeldet bist, mit deinen
Tabs, Cookies und Erweiterungen. Er arbeitet im Hintergrund. Chrome springt nicht nach vorn, dein
Tab bleibt, wo er ist, und du tippst einfach weiter.

Gemacht für [T3 Code](https://github.com/pingdotgg/t3code); läuft mit jedem MCP-Programm (Claude
Code, Codex, Cursor und andere).

> Ein unabhängiges Open-Source-Projekt. Keine Verbindung zu T3 Code oder dessen Machern.

[![Ein Aufruf füllt ein ganzes Formular aus; aus neun Aufrufen werden zwei](docs/film-de.webp)](https://github.com/edgar-kessler/t3-browser-use/releases/latest/download/t3-browser-use-de.mp4)

[Der ganze Film](https://github.com/edgar-kessler/t3-browser-use/releases/latest/download/t3-browser-use-de.mp4) (27 Sekunden, mit Ton; der Shop ist erfunden)

## Was du bekommst

- **Dein echter Browser.** Kein zweites Profil, kein eingebauter Browser, kein neues Anmelden.
- **Im Hintergrund.** Jeder Chat hat seine eigene eingeklappte Tabgruppe mit dem Namen des Chats.
- **Viele Schritte in einem Aufruf.** Formular ausfüllen, klicken, warten, nachsehen: ein Aufruf,
  eine Antwort, und die sagt, was sich auf der Seite geändert hat.
- **Fehlersuche eingebaut.** Konsole, Netzwerk mit Inhalten, Ladezeiten, CPU-Profil, berechnetes
  CSS, Handy- und Dunkelansicht, langsames Netz, erfundene Serverantworten.
- **Du entscheidest pro Website.** Sperren, nur lesen oder voller Zugriff. Ohne Regel wirst du
  zuerst gefragt, oder du wählst „Alles erlauben“.
- **Du siehst, was passiert.** Auf der Seite: der Zeiger des Agenten, ein Rahmen, der Name des
  Chats und ein Stopp-Knopf, solange der Agent arbeitet. Ist er fertig, werden Seite und Tabgruppe
  grün.
- **Mehrere Chats gleichzeitig.** Jeder Chat hat seine eigenen Tabs.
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
ein Agent darüber liest, sind etwa 6.500 Zeichen (rund 1.600 Tokens); Version 0.1 hatte 24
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

Musik im Film: „Baryon“ von [Grumplefunk](https://freemusicarchive.org/music/grumplefunk/single/baryon/),
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), gekürzt und mit Geräuschen gemischt.

## Lizenz

MIT oder Apache-2.0, nach deiner Wahl.
