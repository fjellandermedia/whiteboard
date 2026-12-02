# Whiteboard

Varje elev får en egen whiteboard i webbläsaren. Läraren ser alla tavlor live, kan visa en av dem
på projektorn och spara allas tavlor som en pdf. Själva sidan är statisk och ligger på GitHub Pages.

Strecken går via en liten reläserver som körs som en Cloudflare Worker. Den sparar varje elevs tavla
i upp till en vecka och skickar strecken vidare till läraren, allt över vanlig https (WebSocket), så den
fungerar även på skolnät som blockerar annan trafik. Cloudflares gratisnivå räcker gott för en skola.

## Så här används den

1. Läraren öppnar `index.html`. En rumskod och en QR-kod visas. Med **Byt kod** kan du välja en egen
   kod, till exempel klassens namn, och använda samma kod varje lektion. Koden hör till den webbläsare
   som först använde den, så ingen annan kan öppna lärarvyn för samma kod.
2. Eleverna går till `elev.html` (länken och QR-koden på lärarens sida leder dit med koden ifylld),
   skriver sitt namn och trycker **Gå med**.
3. Eleverna ritar med penna, finger eller mus. Verktyg: fem färger, tre tjocklekar, sudd, ångra (Ctrl+Z)
   och rensa. På enheter med pekskärm finns rutan **Bara penna**: ikryssad ignoreras fingrar, så
   handflatan inte ritar. Rutan kryssas i automatiskt första gången en penna används.
4. Läraren ser alla tavlor i ett rutnät, utan namn: tavlorna heter "Tavla 1", "Tavla 2" och så vidare
   tills du trycker **Visa namn**. Valet gäller fliken tills den stängs. Klicka på en tavla för att visa den stort, bläddra med
   piltangenterna, **F** för fullskärm och **Esc** för att stänga. Visningen uppdateras live.
   Elevens namn är dolt i visningen tills du klickar på **Visa namn** (eller trycker **N**), så att
   tavlor kan visas anonymt på projektorn.
5. **Spara alla som pdf** ger en pdf med en tavla per sida (A4 liggande) med elevens namn.
   Knappen **png** på en tavla sparar bara den tavlan.
6. **Uppgift** öppnar en egen sida där läraren ritar en uppgift med samma verktyg som eleverna.
   **Skicka till alla** gör den till bakgrund på alla elevers tavlor, även hos elever som ansluter
   senare. Eleverna ritar ovanpå och kan inte sudda bort den. Uppgiften syns i rutnätet, i helskärm
   och i pdf/png. **Ta bort uppgift** tar bort den hos alla. Uppgiften ritas i en egen flik; **← Tavlorna**
   tar dig tillbaka till översikten.
   Med textverktyget (**T**) klickar du på tavlan och skriver. Knapparna **x²**, **x₁**, **√x** och
   **a⁄b** ger upphöjt, nedsänkt, roten ur och bråk: markera text och tryck, eller tryck och skriv över
   platshållaren. Symbolraden infogar π, ≤, × med mera. Den som vill kan skriva notationen direkt:
   `x^2`, `x^{10}`, `a_1`, `sqrt(x+1)`, `frac(a,b)`. Klicka på befintlig text för att ändra eller ta bort den,
   eller dra i den för att flytta den.
   Raden **Sparade uppgifter** låter dig förbereda uppgifter i förväg: **Spara** lägger tavlan i
   webbläsarens minne, **Ladda** hämtar den igen och **Skicka till alla** delar ut den. **Exportera fil** och
   **Importera fil** flyttar uppgifter mellan datorer. Uppgiftssidan (`uppgift.html`) går att öppna utan rum
   för att förbereda, men skicka kan man bara när den öppnats via knappen Uppgift på lärarsidan.
7. **Rensa** på en tavla rensar den elevens tavla, även hos eleven. **Rensa alla** rensar alla
   elevers tavlor men låter uppgiften ligga kvar. **Ta bort alla** kopplar bort alla elever och raderar
   deras tavlor från rummet, till exempel inför nästa klass med samma kod.

Rumskoden och en hemlig nyckel per kod sparas i lärarens webbläsare. Bara den webbläsare som först
öppnade rummet kan se tavlorna, och en omladdning hämtar hela rummet från servern igen. Rummet ligger
kvar på servern i en vecka efter senaste användning, så tavlorna från förra lektionen finns kvar tills du
trycker **Rensa alla**. Ett rum som inte använts på en vecka blir ledigt för vem som helst igen. Elevernas streck sparas också lokalt
i deras webbläsare, så en omladdning hos eleven tappar inget. Varje flik räknas som en egen tavla.

## På telefon och surfplatta

Tavlan blir störst med telefonen på sidan. Adressfältet i Safari tar ändå plats; eleven kan dölja det
med **aA → Dölj verktygsfält** i adressfältet, eller lägga sidan på hemskärmen (**Dela → Lägg till på
hemskärmen**), då öppnas den som en app utan adressfält. Senast använda rumskod är ifylld när sidan
öppnas från hemskärmen.

## Installation

### 1. Sidan på GitHub Pages

Slå på GitHub Pages för grenen `main` under *Settings → Pages*. Sidan hamnar på
`https://<användare>.github.io/whiteboard/`.

### 2. Reläservern på Cloudflare

Reläet ligger i mappen `relay/` och publiceras som en Worker på ett (gratis) Cloudflare-konto.
Välj ett av två sätt.

**Från Cloudflares webbsida, utan att installera något:**

1. Logga in på [dash.cloudflare.com](https://dash.cloudflare.com), gå till *Compute (Workers)* och välj
   *Create → Import a repository* (anslut GitHub om du inte gjort det och välj repot `whiteboard`).
2. Ange **Root directory** `relay`, lämna byggkommandot tomt och sätt **Deploy command** till
   `npx wrangler deploy`. Projektnamnet kan vara `whiteboard-relay`.
3. När första publiceringen är klar visas adressen, till exempel
   `https://whiteboard-relay.<ditt-konto>.workers.dev`. Varje push till `main` publicerar reläet igen.

**Från terminalen:**

```bash
cd relay
npm install
npx wrangler login
npx wrangler deploy
```

Sista kommandot skriver ut adressen till reläet.

### 3. Peka sidan mot reläet

Öppna `config.js` och byt platshållaren mot reläets adress:

```js
window.WB_RELAY_URL = window.WB_RELAY_URL || 'https://whiteboard-relay.ditt-konto.workers.dev';
```

Det går bra att göra direkt på GitHub: öppna filen, klicka på pennan, ändra, och spara (commit).
Vänta någon minut och ladda om lärarsidan hårt (Ctrl+Shift+R). Status ska då bli "Redo, väntar på elever".

Du kan kontrollera att reläet svarar genom att öppna reläadressen i webbläsaren: den ska visa
`{"name":"whiteboard-relay","ok":true}`.

## Om WebSocket är blockerat

Sidorna pratar normalt med reläet över WebSocket, som är det billigaste sättet hos Cloudflare. Om
WebSocket inte går att öppna, för att nätverket stoppar det eller för att servern som sidan ligger på
skickar en säkerhetsregel (Content-Security-Policy) som bara tillåter https, byter sidan automatiskt till
ett https-läge: inkommande data via en https-ström och utgående via vanliga https-anrop. Valet syns under
"Detaljer om anslutningen" och kommer ihåg för fliken. Allt fungerar likadant, men varje https-anrop
räknas som en hel förfrågan hos Cloudflare i stället för en tjugondel, så en hel klass som ritar förbrukar
gratisnivåns dygnspott på ungefär en och en halv timme. På betalnivån (5 dollar per månad) spelar det
nästan ingen roll. `window.WB_TRANSPORT = 'sse'` eller `'ws'` i `config.js` tvingar fram ett läge.

## Sidan under en annan adress utan tillgång till servern

Vill du att whiteboarden ska nås under till exempel `https://skolan.se/whiteboard/` men bara kan ladda
upp filer dit, och serverns säkerhetsregler (Content-Security-Policy) stoppar kopplingen till reläet,
kan du använda skalsidorna i mappen `skal/`. De är tre små html-filer som visar appen från dess riktiga
adress i en ram som fyller hela fönstret. Adressfältet visar skolans adress, elevlänk och QR-kod pekar
på skolans adress, men allt körs från den riktiga platsen och skolans regler gäller inte inuti ramen.

1. Öppna `skal/index.html`, `skal/elev.html` och `skal/uppgift.html` och kontrollera raden `var APP = …`
   så att den pekar på appens riktiga adress.
2. Ladda upp de tre filerna till mappen på skolans server. Inget annat behöver laddas upp dit.

Förutsättningen är att serverns regler tillåter ramar till appens adress. En regel som bara innehåller
`connect-src` gör det; en regel med `frame-src` eller `default-src` utan appens adress gör det inte, och
då måste den som sköter servern ändra regeln.

## Personuppgifter

Det eleven skriver som namn och ritar skickas via reläservern till läraren och sparas där i upp till en
vecka efter att rummet senast användes, därefter raderas det automatiskt. Reläet körs på ditt eget
Cloudflare-konto och inga andra kan läsa rummet utan lärarens nyckel. Be eleverna skriva förnamn eller
smeknamn. Namnet sparas också i elevens egen webbläsare för att slippa skrivas igen.

## Bibliotek

- [pdf-lib](https://pdf-lib.js.org/) (MIT), `vendor/pdf-lib.min.js`
- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT), `vendor/qrcode.js`
- [wrangler](https://developers.cloudflare.com/workers/wrangler/) (Apache 2.0) för att publicera reläet

## Vid uppdatering

Skript- och stilfilerna laddas med en versionsparameter (`?v=…`) i `index.html` och `elev.html`.
Höj den i båda filerna när du ändrar någon js- eller css-fil, annars kan webbläsare blanda gamla och nya
filer från cachen och sidan slutar fungera tills cachen går ut.
