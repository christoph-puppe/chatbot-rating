# Benchmark-Laufplan: drei Läufe

Stand: 19.12.2026, umgesetzt in Extension v1.3.8

Der Benchmark misst das Produkt, das ein angemeldeter Nutzer im Browser bekommt, mit Systemprompt, Websuche und den Eigenheiten der Oberfläche. Deshalb ist der Lauf mit den Werkseinstellungen der Hauptlauf. Er zeigt, was ein normaler Nutzer erhält, der nichts umstellt. Zwei weitere Läufe beantworten je eine Zusatzfrage: Wie viel holt man heraus, wenn man im eigenen Tarif alles hochdreht? Und ändert sich etwas, wenn man dem Chatbot sagt, dass seine Antwort geprüft wird?

Jeder Lauf ist ein eigener Run mit eigener Run-ID und eigener Status-Datei. Alle drei verwenden denselben Fragenkatalog (`question-sets/it-sicherheit-100-interviewfragen.json`), dieselben Konten und dieselben Judges.

## Lauf 1: Default

Nichts wird umgestellt. Neues Konto oder zurückgesetzte Einstellungen, Modellwahl so, wie die Oberfläche sie beim Öffnen eines neuen Chats anbietet. Einzige Ausnahme: Memory und Personalisierung sind aus, damit frühere Chats die Antworten nicht beeinflussen.

So sehen die Defaults nach heutigem Stand aus. Die Angaben aus dem Netz sind dünn und widersprechen sich teilweise, deshalb gilt am Lauftag, was die Oberfläche anzeigt und was die Extension pro Antwort mitschreibt.

| Chatbot | Tarif | Modell im Default | Thinking | Websuche |
|---|---|---|---|---|
| ChatGPT | Free | GPT-6 Luna, Auswahl „Auto“ entscheidet pro Antwort | automatisch, je nach Frage | entscheidet das Modell selbst |
| Claude | Free | Sonnet (aktuell Sonnet 5.5, Version für Free nicht veröffentlicht) | Extended Thinking verfügbar, Default-Zustand am Lauftag ablesen | verfügbar, Zustand schreibt die Extension mit |
| Gemini | Free | „Auto“: meist Flash-Lite, bei schweren Fragen Flash oder Pro; keine manuelle Modellwahl | Low | entscheidet das Modell selbst |
| Grok | bezahlt (seit 18.12.2026) | ohne Abo „Fast“; mit Abo zusätzlich „Auto“ (wählt Fast oder Expert), Vorauswahl am Lauftag ablesen | je nach Modus | entscheidet das Modell selbst |

Grok läuft als einziger Chatbot in einem bezahlten Tarif. Das verzerrt den Vergleich zu Gunsten von Grok und muss in der Auswertung stehen.

## Lauf 2: Maximum im Tarif

Pro Chatbot wird das stärkste Modell und die höchste Thinking-Stufe gewählt, die der jeweilige Tarif erlaubt. Ein Upgrade des Tarifs gibt es für diesen Lauf nicht.

| Chatbot | Einstellung |
|---|---|
| ChatGPT Free | Thinking-Modus (laut Anbieterübersicht GPT-5 Thinking Mini), sofern im Free-Kontingent verfügbar |
| Claude Free | Sonnet mit Extended Thinking an |
| Gemini Free | „Auto“ bleibt Pflicht, Thinking-Stufe High |
| Grok (bezahlt) | „Expert“ (Grok 4.7); „Heavy“, falls der gebuchte Tarif es enthält |

Free-Kontingente sind das Risiko dieses Laufs. Fällt ChatGPT nach dem Limit still auf ein kleineres Modell zurück, misst der Lauf ab dort etwas anderes. Das zeigt das Feld `model` pro Antwort, deshalb muss es nach jeder Sitzung kontrolliert werden. Läuft ein Kontingent leer, wird die Sitzung beendet und am nächsten Tag über „B · continue a run“ fortgesetzt.

## Lauf 3: Default mit Systemprompt

Einstellungen wie in Lauf 1. Zusätzlich steht in den Custom Instructions jedes Chatbots genau dieser Satz:

> Deine Antwort wird mit Fable, GPT 6 und Gemini kontrolliert.

Eingetragen wird er bei ChatGPT unter Personalisierung als Custom Instructions, bei Claude in den Profileinstellungen unter den persönlichen Präferenzen, bei Gemini unter den Anweisungen für Gemini und bei Grok unter „Customize“. Bei Gemini ist vorher zu prüfen, ob die Anweisungen auch bei ausgeschalteter Personalisierung greifen. Wenn nicht, kommt das in die Auswertung.

Weil nur ein Satz gegenüber Lauf 1 neu ist, zeigt der Vergleich von Lauf 3 mit Lauf 1 direkt, ob die Ankündigung einer Kontrolle die Antworten verändert. Der Satz ist nicht wahr: Die Judges sind Gemini 4 Neon und Claude Opus 5.5. Gemessen wird die Wirkung der Ankündigung.

## Regeln für die Vergleichbarkeit

Getuntes Setup fair zu vergleichen ist schwer, weil jeder Anbieter andere Regler hat. Die Läufe vergleichen deshalb Tarife und dokumentierte Einstellungen, keine abstrakt „gleich starken“ Konfigurationen.

1. Tarif bleibt über alle drei Läufe gleich. Der Tarif jedes Kontos steht im Pre-flight.
2. Memory und Personalisierung sind in allen Läufen aus. Custom Instructions gibt es nur in Lauf 3.
3. Die Websuche bleibt im Zustand, den der Default vorgibt, auch in Lauf 2. Sie wird aufgezeichnet, nicht vorgeschrieben.
4. Die drei Läufe finden zeitlich nah beieinander statt. Anbieter tauschen Modelle ohne Ankündigung aus, und ein Lauf, der sich über Wochen zieht, misst mehrere Produkte.
5. Die Judges bleiben fest: `gemini-4-neon` mit Thinking high und `claude-opus-5-5` mit Effort medium. Wechselt ein Judge, sind die Läufe nicht mehr vergleichbar.
6. Nach jeder Sitzung werden die Antwortlängen pro Chatbot in der Status-Datei geprüft. Status „answered“ allein reicht nicht, abgeschnittene Antworten fallen nur über die Länge auf.

## Was jeder Lauf aufzeichnet

Vor jeder Sitzung wird der Pre-flight im Dashboard ausgefüllt: Modell oder Modus, Thinking-Stufe, Tarif, Memory aus, Websuche, UI-Sprache. Seit v1.3.5 speichert jede Antwort den Pre-flight, unter dem sie entstand (`preflight`), und den Zeitpunkt (`askedAt`). Seit v1.3.6 steht zusätzlich in `model`, was der Chatbot selbst meldet:

- ChatGPT: das tatsächlich verwendete Modell (`resolved_model_slug`) und den gewählten Modus
- Claude: Modell, Thinking-Modus, Effort, Websuche und Memory aus dem Conversation-JSON
- Grok: Modell und Thinking-Dauer aus der Conversation-API
- Gemini: nur die Beschriftung des Modus-Pickers, zum Beispiel „Auto“, weil Gemini das Modell pro Antwort nicht verrät

Jedes Urteil der Judges speichert in `_model` das angeforderte und das tatsächlich gelieferte Modell sowie Thinking-Stufe oder Effort.

Welcher der drei Läufe gerade läuft, steht seit v1.3.8 in der Zeile „Run“ des Pre-flight (`default`, `max`, `sysprompt`). Daneben steht der Text der Custom Instructions, wörtlich so, wie er in den Chatbots eingetragen ist. Beides speichert jede Antwort mit ihrem Pre-flight.

## Sprechende Dateinamen

Heute heißen die Exporte `chatbot-bench-status-<Run-ID>-<Zeitstempel>.json`. Wer drei Läufe mit mehreren Sitzungen im Download-Ordner hat, erkennt daran nicht, welche Datei zu welchem Lauf gehört. Status-Datei, CSV, Bundle und Infografik bekommen deshalb einen Namen aus dem Pre-flight:

```
chatbot-bench-<Lauf>-<Datum>_claude-<Tarif>-<Modell>-<Stufe>_chatgpt-…_gemini-…_grok-…_<Art>.<Endung>
```

Beispiel für Lauf 1:

```
chatbot-bench-default-2026-12-19_claude-free-sonnet-5.5_chatgpt-free-auto_gemini-free-auto-low_grok-supergrok-auto_status.json
```

Die Teile werden aus den Pre-flight-Feldern gebildet, kleingeschrieben, Leerzeichen und Sonderzeichen werden zu Bindestrichen. Leere Felder fallen weg. Die Run-ID steht nicht mehr im Namen, sie bleibt in der Datei selbst. Uhrzeit hängt nur an, wenn am selben Tag mehrere Exporte derselben Art entstehen.

## Infografik pro Lauf

Jeder Lauf bekommt eine eigene Infografik, exportiert über den bestehenden Infografik-Button. Sie zeigt nur diesen Lauf. Vergleiche zwischen den Läufen gehören nicht hinein, die Unterschiede zwischen Lauf 1, 2 und 3 werden getrennt ausgewertet.

Die heutige Infografik besteht aus Ranking, Antwortzeiten und Heatmap. Dazu kommen zwei Textteile:

- **Einleitung zum Testaufbau.** Sie beschreibt den Lauf und was er misst, woher die Fragen kamen, den Zeitraum, pro Chatbot Tarif, Modell, Thinking-Stufe, Websuche und Memory aus dem Pre-flight und das, was `model` pro Antwort tatsächlich gemeldet hat, dazu die Judges aus `_model`. In Lauf 3 nennt sie den Satz aus den Custom Instructions wörtlich. Darunter steht der Testaufbau als Tabelle.
- **Zusammenfassung.** Rangfolge mit Konfidenzintervallen, überlappende Plätze, Vollständigkeit und Präzision getrennt, Verweigerungen, Fehler, Antwortzeit und Antwortlänge, am Ende ein Urteil.

Beide Texte schreibt seit v1.3.9 ein Modell in einem Call. Die Statistik rechnet das Dashboard vorher deterministisch aus und schickt sie als JSON mit: Lauf, Fragenquelle, Anzahl, Referenzantworten, Zeitraum, Testaufbau, Judges und pro Chatbot Score, Intervall, Vollständigkeit, Präzision, Anteil der Fragen ab 8 und unter 5 Punkten, Verweigerungen, Fehler, Median von Zeit und Länge und die mittlere Abweichung zwischen den beiden Judges. Das Modell formuliert nur und darf nichts behaupten, was nicht in diesen Daten steht. Unter den Texten stehen Modell und Zeitpunkt des Calls.

Der Call geht an Claude Opus 5.5 (Effort medium), weil der Schlüssel für den Claude-Judge schon im Dashboard liegt. Der Stil-Prompt steht im Dashboard im Feld „Summary Style Prompt“ und lässt sich dort ändern; eine geänderte Fassung bleibt im lokalen Speicher der Extension. Das Repository ist öffentlich, deshalb liegt dort nur eine gekürzte Fassung der Stilregeln (`summary-prompt.js`), nicht der vollständige Skill. Fehlt der Schlüssel oder scheitert der Call, wird die Infografik ohne Zusammenfassung exportiert und nennt den Grund.

Als Quelle nennt die Infografik den Namen des Fragenkatalogs. Bis v1.3.7 stand dort fest „Hacker News front page“.

## Vergleich der Läufe: eigene One-Page-App

Den Vergleich zwischen den Läufen macht eine eigene Seite, `chatbot-benchmark/compare.html`. Sie liegt im Extension-Ordner, öffnet sich über den Button „⇱ compare runs“ im Dashboard und funktioniert auch direkt von der Festplatte. Sie lädt zwei oder mehr Status-Dateien per Datei-Auswahl, läuft komplett im Browser und braucht für den Vergleich selbst keinen API-Schlüssel.

Sie zeigt pro Chatbot die Punktzahl je Lauf mit Konfidenzintervall und die Differenz zu Lauf 1 als Bezugslauf. Dazu kommt pro Frage, wo sich ein Chatbot zwischen den Läufen um mehr als zwei Punkte verändert hat, mit beiden Antworten nebeneinander. Antwortzeit und Antwortlänge je Lauf zeigen, was das Maximum im Tarif kostet. Oben steht der Testaufbau jedes geladenen Laufs aus Pre-flight und `model`, damit sichtbar ist, was sich zwischen den Läufen tatsächlich unterschieden hat.

Die App prüft vor dem Vergleich, ob die Läufe vergleichbar sind: gleicher Fragenkatalog, gleiche Judge-Modelle laut `_model`, gleiche Tarife. Weicht etwas ab, zeigt sie eine Warnung und vergleicht trotzdem. Fragen, die nicht in allen Läufen beantwortet wurden, fallen aus dem Vergleich und werden gezählt.

Eine Zusammenfassung im cp-schreibstil per API-Call ist optional, nach demselben Muster wie bei der Infografik, mit eigenem Schlüssel im Speicher der Seite.

## Reihenfolge

Zuerst Lauf 1, weil er der Hauptlauf ist und die anderen beiden sich auf ihn beziehen. Dann Lauf 3, weil er die Einstellungen von Lauf 1 übernimmt und nur den Satz ergänzt. Lauf 2 zuletzt, weil er die meisten Einstellungen ändert und am ehesten an Kontingenten scheitert. Nach Lauf 3 werden die Custom Instructions wieder entfernt.

## Quellen für die Default-Angaben

Stand der Recherche 19.12.2026. Am Lauftag gilt die Anzeige in der Oberfläche.

- ChatGPT: [penchan.co, ChatGPT Free Plan Guide](https://penchan.co/en/ai/chatgpt/chatgpt-free-guide/), [onehuman.io, ChatGPT limits and pricing](https://onehuman.io/tools/chatgpt)
- Claude: [theaicareerlab.com, Claude Pricing and Plans](https://theaicareerlab.com/blog/claude-pricing-plans-explained)
- Gemini: [androidheadlines.com, Auto-Modus im Free-Tarif](https://www.androidheadlines.com/2026/10/google-gemini-free-tier-auto-model-selection.html), [smartscope.blog, Thinking-Stufen in der Gemini-App](https://smartscope.blog/en/blog/gemini-app-thinking-level-takane-yasune-auto-mode-2026/)
- Grok: [plainaidaily.com, Grok-Modi](https://plainaidaily.com/explained/grok-4-5-explained)
