# 📺 Denní titulek na Twitchi

Skript `twitch-title.js` nastaví titulek tvého kanálu na Twitchi na náhodnou českou hlášku z instance No-as-a-Service. Je určený ke spouštění jednou denně přes časovač systemd. Při každém běhu:

1. obnoví přístupový token a nový refresh token hned uloží zpět do souboru,
2. ověří token a zjistí z něj ID kanálu,
3. stáhne hlášku z API; prázdnou nebo delší než 140 znaků zkusí stáhnout znovu, celkem nejvýš třikrát,
4. nastaví hlášku jako titulek kanálu a vypíše ji.

Hlášky bere z veřejné instance `https://miroslavkral.eu/ne`. Hlášky i API pocházejí z repozitáře [no-as-a-service](https://github.com/panpeacemaker/no-as-a-service), kde najdeš i návod, jak si API spustit u sebe. Pokud provozuješ vlastní instanci, nasměruj na ni proměnnou `NAAS_URL`, třeba `http://127.0.0.1:3000/ne`. Skript nepotřebuje žádné další závislosti, stačí Node.js 20 nebo novější. Když cokoli selže, skončí s chybovým kódem a systemd běh označí jako neúspěšný.

## Proměnné prostředí skriptu

| Proměnná | Výchozí hodnota | Význam |
|---|---|---|
| `TWITCH_CLIENT_ID` | povinná | Client ID tvé aplikace na Twitchi. |
| `TWITCH_CLIENT_SECRET` | povinná | Client Secret tvé aplikace. |
| `TWITCH_TOKEN_FILE` | povinná | Cesta k JSON souboru s `refresh_token`. Skript ho při každém běhu přepíše. |
| `NAAS_URL` | `https://miroslavkral.eu/ne` | Adresa, ze které skript bere hlášky. |

## Jednorázové nastavení

V příkladech nahraď `UZIVATEL` uživatelem, pod kterým skript poběží. Nejbezpečnější je vlastní systémový uživatel bez hesla a bez shellu:

```bash
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin naas-twitch
```

Za `UZIVATEL` pak všude dosaď `naas-twitch`.

1. Na [dev.twitch.tv/console](https://dev.twitch.tv/console) zaregistruj aplikaci. Jako OAuth Redirect URL zadej `http://localhost:8765` a jako typ klienta zvol `Confidential`. Poznamenej si Client ID a vygeneruj Client Secret.

2. Připrav soukromý adresář na token:

   ```bash
   sudo install -d -o UZIVATEL -m 700 /var/lib/naas-twitch
   ```

   Client ID a Client Secret ulož do `/etc/naas-twitch.env`, který patří rootovi a má práva `600`. Systemd ho načte ještě před přepnutím na `UZIVATEL`, takže ho uživatel sám číst nemusí.

   ```bash
   sudo install -m 600 -o root -g root /dev/null /etc/naas-twitch.env
   sudoedit /etc/naas-twitch.env
   ```

   ```ini
   TWITCH_CLIENT_ID=tvoje_client_id
   TWITCH_CLIENT_SECRET=tvuj_client_secret
   ```

3. Přihlas se v prohlížeči jako majitel kanálu a otevři tuto adresu. `CLIENT_ID` nahraď svým Client ID a `NAHODNY_RETEZEC` libovolným náhodným textem:

   ```
   https://id.twitch.tv/oauth2/authorize?response_type=code&client_id=CLIENT_ID&redirect_uri=http://localhost:8765&scope=channel%3Amanage%3Abroadcast&state=NAHODNY_RETEZEC
   ```

   Po schválení tě Twitch přesměruje na `http://localhost:8765/?code=...&state=...`. Stránka se nejspíš nenačte, to nevadí. Zkontroluj, že `state` v adrese odpovídá tvému řetězci, a zkopíruj hodnotu `code`. Kód platí jen krátce a použít jde jen jednou.

4. Vyměň kód za tokeny a odpověď ulož rovnou do souboru s tokenem. Client ID a Client Secret si příkaz vezme z `/etc/naas-twitch.env`. Client Secret pak dostane `curl` rourou uvnitř rootovského shellu, takže se neobjeví v historii shellu, v logu sudo (ani při zapnutém záznamu vstupu a výstupu) ani ve výpisu procesů. Samotný `curl` běží pod uživatelem `UZIVATEL`, takže soubor s tokenem rovnou patří jemu. Závěrečný `chmod` mu nastaví práva `600`, i kdyby `runuser` přes PAM změnil umask. `KOD` nahraď zkopírovaným kódem:

   ```bash
   sudo sh -c 'umask 077 && . /etc/naas-twitch.env && printf %s "$TWITCH_CLIENT_SECRET" |
     runuser -u UZIVATEL -- curl -sSf -X POST https://id.twitch.tv/oauth2/token \
     --data-urlencode "client_id=$TWITCH_CLIENT_ID" \
     --data-urlencode client_secret@- \
     --data-urlencode code=KOD \
     --data-urlencode grant_type=authorization_code \
     --data-urlencode redirect_uri=http://localhost:8765 \
     -o /var/lib/naas-twitch/token.json && chmod 600 /var/lib/naas-twitch/token.json'
   ```

   Když Twitch kód odmítne, `curl` skončí s návratovým kódem 22. Nic dalšího se pak neprovede a soubor s tokenem se nezapíše. Nejdřív oprav příčinu: zkontroluj Client Secret v `/etc/naas-twitch.env` a Redirect URL zaregistrovanou v konzoli Twitche, která musí být přesně `http://localhost:8765`. Potom zopakuj krok 3, protože kód už mohl být použitý nebo mezitím vypršel, a nakonec krok 4.

5. Stáhni kód skriptu do `/opt/naas-twitch`:

   ```bash
   sudo git clone https://github.com/panpeacemaker/naas-twitch.git /opt/naas-twitch
   ```

   Skript poběží pod uživatelem `UZIVATEL`, takže ten musí adresář umět číst. Proto kód neleží v domovském adresáři.

## Spouštění přes systemd

`/etc/systemd/system/naas-twitch.service`:

```ini
[Unit]
Description=Denní titulek na Twitchi z No-as-a-Service
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
TimeoutStartSec=5min
User=UZIVATEL
EnvironmentFile=/etc/naas-twitch.env
Environment=TWITCH_TOKEN_FILE=/var/lib/naas-twitch/token.json
StateDirectory=naas-twitch
StateDirectoryMode=0700
UMask=0077
ExecStart=/usr/bin/node /opt/naas-twitch/twitch-title.js

NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
InaccessiblePaths=/dev/shm
PrivateUsers=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
ProcSubset=pid
RestrictAddressFamilies=AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
PrivateIPC=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallFilter=~@privileged @resources
SystemCallErrorNumber=EPERM
```

Druhá část sekce `[Service]` zavírá skript do sandboxu. Skript může číst systém a svůj kód, ale trvale zapisovat smí jen do `/var/lib/naas-twitch`. Dočasné soubory může zapisovat do soukromých adresářů `/tmp` a `/var/tmp`. Síťová spojení otevírá jen přes IPv4 a IPv6. Nevidí domovské adresáře, sdílenou paměť `/dev/shm`, cizí procesy ani zařízení a nezíská žádná oprávnění navíc. `MemoryDenyWriteExecute=yes` v seznamu záměrně chybí, protože JIT překladač v Node.js potřebuje paměť, do které lze zapisovat a zároveň z ní spouštět kód. Jak přísný sandbox je, ukáže `systemd-analyze security naas-twitch.service`.

`/etc/systemd/system/naas-twitch.timer`:

```ini
[Unit]
Description=Každé ráno nový titulek na Twitchi

[Timer]
OnCalendar=*-*-* 06:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

Časovač zapneš takto:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now naas-twitch.timer
```

Když je stroj v šest ráno vypnutý, díky `Persistent=true` se zmeškaný běh spustí hned po startu. Když chceš titulek změnit hned a podívat se, jak to dopadlo:

```bash
sudo systemctl start naas-twitch.service
sudo journalctl -u naas-twitch.service
```

Soubor s tokenem skript při každém běhu přepíše, protože Twitch může refresh token vyměnit. Obsah souboru proto nikam nekopíruj a nedávej ho do repozitáře. Kdo má token spolu s Client Secret, může měnit nastavení tvého kanálu. Když token přestane platit, třeba po změně hesla nebo odebrání přístupu aplikaci, zopakuj kroky 3 a 4.

## Test

```bash
npm test
```

Test vyzkouší skript proti falešnému `fetch`, takže nikam po síti nesahá.
