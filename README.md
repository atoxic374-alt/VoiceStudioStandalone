# Voice Studio Standalone

Voice Studio is a single-purpose dashboard extracted from the original Discord Account Manager. It connects Discord accounts, moves them into voice rooms, controls their voice state (including a test picture for camera and Go Live), runs repeating room and state tasks, and manages server tags, profile images and Playing buttons.

## What changed

The extracted app has its own Express server, browser UI, encrypted persistent account store, persisted voice-session metadata, and focused test suite. The page is made of native ES modules and needs no build step. It is Arabic by default with an English switch, has a dark and a light theme, works on phones, and stays current through the server's live events. A live update never changes what is typed or selected in a form.

The gateway confirmation path was also hardened. The timer is created before any early failure can call cleanup, so a missing shard or a non-ready gateway returns immediately instead of leaving a request stuck. State changes are validated so a deafened account cannot be marked as broadcasting video or screen share.

Rooms are entered and changed with one Gateway voice-state update, and an action only counts as done when Discord's own event confirms it. The app does not open the login library's voice socket for this: since March 2026 Discord closes voice connections without DAVE (end-to-end encryption) with code `4017` everywhere except in Stage rooms.

## Run locally

```bash
npm install
cp .env.example .env            # then set the passwords and the key in it
node --env-file=.env server.js
```

Open [http://localhost:5050](http://localhost:5050) and log in with the `APP_PASSWORD` from that file. Without a password the page stays locked and says so. Where the variables are already set, as on Railway, `npm start` is enough.

Connected Discord tokens are stored encrypted in `data/accounts.enc` and saved accounts are restored after restart; voice sessions, automation tasks, and Playing sessions are persisted in their corresponding JSON files. The loader accepts canonical and uploader-renamed files (for example `accounts.enc(1).txt` or `voice-sessions (1).json`) and merges valid copies instead of silently reading just the first file; where they differ, the newest one counts. After a complete start the merged copies are moved into a hidden `.merged-copies-*` folder, so that they do not bring removed accounts and tasks back. If a start cannot restore every saved task, the task file is first copied to `.automation-tasks.failed-restore-*.json` in the same folder. A portable backup should include `accounts.enc`, `voice-sessions.json`, `automation-tasks.json`, `playing-sessions.json`, and the same `DATA_ENCRYPTION_KEY` configured on the source host. Keep the key in the host's secret-variable store; without it the encrypted account file cannot be decrypted. Never replace `accounts.enc` with a plaintext token JSON. There is no account-count restore limit: 50 or more saved accounts are processed through a small concurrency window of 2, so they do not all open Gateway sessions at the same instant. Each token is checked through Discord REST before a Gateway session is opened, so revoked tokens fail cheaply; failed Gateway clients are destroyed immediately. An account that cannot connect because of an outage is tried again after 5 minutes, then less often, up to once an hour (`ACCOUNT_RETRY_MS`); the overview shows when it last connected and when it was tried last. An account whose token Discord refuses is removed at once, with its room, tasks, and Playing setup, both from the server and from the open pages. The refusal has to be repeated one second later, so a single wrong answer removes nobody; an outage, a rate limit, or a requested verification never does. The names of the last 50 are kept in `data/refused-accounts.log`, and the page tells about them when it is opened. To bring such an account back, link it with its new token and set it up again. After account restoration, saved automation and Playing settings are restored for the matching account names. Set `ACCOUNT_RESTORE_CONCURRENCY` and `ACCOUNT_CONNECT_CONCURRENCY` explicitly in Railway when the instance has measured memory headroom. Set `DATA_ENCRYPTION_KEY` to a stable random value in production; the loader also tries the current `APP_PASSWORD` and the local-development fallback so an older export can be migrated when its original key is still available. Set `DATA_DIR` only when the Railway Volume is mounted at `/app/data` or another custom path. Use HTTPS or `localhost` when deploying the browser UI so browser media permissions are available.

At every process start and account change, the server writes two local JSON diagnostic snapshots in `data/`: `active-tokens.json` and `failed-tokens.json` retain their legacy filenames but contain account names, status, timestamps, and a sanitized error only—not tokens. In addition to the encrypted `accounts.enc`, the app now mirrors saved account names and tokens into `data/accounts.json` in readable plaintext, as explicitly requested by the owner. The JSON mirror is atomically replaced and restricted to file mode `0600`, and `data/*.json` is ignored by Git; these controls do not encrypt it. Protect the Railway Volume and backups, never upload or share `accounts.json`, and rotate all tokens immediately if it is exposed. Set a stable, random `DATA_ENCRYPTION_KEY` in production to protect the encrypted copy. `discord-client-profiles.json` and `account-session-contexts.json` keep the simulated device of each account, its current Gateway session id, and any cookies that were set through the API. They hold no tokens, have the same file mode, and are not encrypted.

## One-file migration

On the source deployment, sign in as the owner and download `https://<source-host>/api/storage/portable-backup`. The authenticated endpoint creates one JSON backup containing only currently connected account records (still AES-256-GCM encrypted), plus their saved voice sessions and matching automation/Playing settings. On the destination, set the same `DATA_ENCRYPTION_KEY` as the source, upload the downloaded file into the mounted data directory, and restart the service. The importer accepts the timestamped filename produced by the Download button directly, or `voice-studio-portable-backup.json`. Startup validates the bundle checksum and verifies the account key before importing. Existing destination account/session/task files are moved into a hidden `.pre-portable-import-*` recovery folder, then the backup becomes the active data set so stale accounts are not merged into the migration. A marker prevents re-importing the same backup on every restart. The bundle deliberately excludes `.env`, passwords, diagnostic snapshots, and log files. A failed key check leaves the bundle and destination data unchanged.

## Test and check

```bash
npm run check       # syntax of every script
npm test            # all tests
npm run test:scale  # load test with many simulated accounts
```

The tests keep their data in a temporary folder and never touch `data/`. `voice-core.test.js` covers the Gateway payloads, their confirmation and the failure paths. `discord-flows.test.js` runs whole workflows (linking, rooms, tasks, restore, tags, Playing, profile images) with the real login library on a simulated Discord. `discord-commands.test.js` does the same for the commands written in Discord, `refused-tokens.test.js` for accounts whose token Discord refuses, and `server-joins.test.js` for joining servers by invite: rules, questions, approval, refusals, and several accounts. `ui.test.js` checks that the files of the page fit together, that every text exists in both languages, and that the translated server messages are still the ones the server sends.

## Account dashboard and background tasks

### Configuring the connected-account limit

The connected-account cap is controlled by the `Limit` environment variable. In Railway, open the service's **Variables** settings and add `Limit` with a positive whole number, such as `50`; redeploy or restart the service for the change to take effect. If `Limit` is unset or invalid, the app uses the default of `30`. This only changes the app's cap; increasing it also increases memory, socket, and Discord rate-limit usage, so raise it within the capacity of your Railway service.

The dashboard accepts one account at a time or a bulk list. Bulk lines may be written as `name | token` or as a token alone. The server connects with a small concurrency window rather than opening hundreds of Gateway sessions at once; a single request accepts up to 500 entries and larger collections can be submitted in additional batches. There is no technically safe literal infinity: each connected account consumes memory, sockets, Discord rate-limit budget, and operating-system resources. The UI therefore reports individual successes and failures instead of failing the whole batch.

Each connected account is shown with its avatar, display name, username, guild nickname when available, Discord user ID, presence status, current guild/channel, and current voice flags. Active sessions also show in the session list and refresh automatically.

The dashboard also says what needs a person: why an account is offline, until when Discord limits its login, and when Discord requires something from its owner, such as a verified phone number. A login limit longer than one minute is not waited for, so it does not hold up the other accounts; the account is tried again after the time that Discord named.

The Automation section starts and stops room rotation and voice-state cycling. Rotation visits only the voice rooms explicitly selected in the selected server at the configured interval, in order or at random. State cycling applies the selected states one after another. An account has one state at a time: Stream, Video, Deafen, Mute or Unmute. It can be in one task of each kind, both in the same server; a new task of the same kind replaces the old one. Tasks are saved in `automation-tasks.json` and continue after a restart.

A change made by hand holds until the next step of the task: moving an account or changing its state in the Voice section is not undone in between.

### Commands written in Discord

| Command | Written by | What it does |
| --- | --- | --- |
| `off` | the connected account | Pauses its tasks and takes it out of its room |
| `on` | the connected account | Brings it back to its room and continues its tasks |
| `rot <room-id> <room-id> ...` | the connected account | Moves it between these rooms every 15 minutes and changes its voice state every 10 minutes |
| `disconnect` | the connected account | Removes the account, its tasks, and its Playing setup. The page cannot remove accounts; one whose token Discord refuses is removed automatically. |
| `time 10m <room-id>`, `time off` | an owner | Gathers all accounts in one room for a while |
| `start`, `stop` | an owner | Starts or stops every saved Playing setup |

A command is written in a text room, with or without `DISCORD_COMMAND_PREFIX` (for example `!off`). With `DISCORD_COMMAND_PREFIX_REQUIRED=true` it only counts with the prefix, so that an ordinary `off` or `disconnect` in a chat does nothing. The first four act only on the account that wrote them. The others need the author's Discord ID in `DISCORD_COMMAND_OWNERS` and are ignored while that list is empty. `DISCORD_COMMAND_CHANNEL_ID` limits all commands to one channel.

The message shows `⏳` while the command runs, then `✅` or `❌`. `⚠️` is added when the command was carried out but some accounts had to be left out. The **Commands** section of the page lists the last 20 commands with the reason of every failure, and warns when no owner is set or when no connected account can see the configured channel.

**`off`** saves the room and the voice state of the account, also when it has no task, and it survives a restart. A room rotation keeps its remaining time and a state cycle its position. If the account is in no room and has no task, nothing happens and the command succeeds. While Discord's Gateway reconnects, the leave is queued and the command still gets `✅`: the tasks are paused and the account leaves as soon as the connection is back.

**`on`** returns the account to that room. If someone put it into another room since `off`, it stays there. A room rotation moves it to its next room at once and starts a fresh interval. `on` gets `❌` when there is nothing to turn on, when several room rotations or tasks in different servers make the destination unclear, or when Discord does not confirm the room. The tasks then stay paused, so `on` can be sent again.

Neither command waits for a camera or stream that is still connecting. An action already sent to Discord may still finish.

**`rot`** is written in the server that has the rooms. It needs at least two different voice rooms that the account may enter; IDs or room mentions are separated by spaces, commas, semicolons, or pipes. The account enters the first room, and `✅` confirms that. The voice states are Unmute, Mute, Camera, and Stream in random order, each once before any repeats; the first one is applied in the background. A new `rot` replaces the older tasks of this account, while other accounts in shared tasks stay enrolled. A task started from the page replaces only the account's task of the same kind.

### Temporary room override (`time`)

أرسل `time 10m <room-id>` من حساب معرّفه في `DISCORD_COMMAND_OWNERS` لجمع الحسابات المتصلة في روم أو Stage واحد. تُكتب المدة بالثواني أو الدقائق أو الساعات (`30s` و`10m` و`2h`) حتى 24 ساعة، ويُكتب الأمر داخل السيرفر الذي فيه الروم. الحساب غير المتصل أو الذي لا يستطيع دخول الروم يُستثنى ولا يمنع البقية، وتظهر `⚠️` على الرسالة، والاسم والسبب في قسم **Commands**. يُرفض الأمر إذا لم يستطع أي حساب الدخول، أو كان الروم لا يتسع للجميع، أو كان مؤقت آخر يعمل.

أثناء المؤقت تتوقف كل مهام هذه الحسابات، حتى مهامها في سيرفرات أخرى، لأن الحساب لا يكون إلا في روم واحد. ولا يمكن نقلها أو ربط حسابات جديدة، ويظهر تنبيه بالوقت المتبقي في كل أقسام الواجهة. عند انتهاء المدة أو بأمر `time off` يعود كل حساب إلى الروم الذي كان فيه، ويخرج من لم يكن في روم، وتكمل المهام التي كانت تعمل. ما كان متوقفًا قبل الأمر يبقى متوقفًا. حالة المؤقت محفوظة ضمن `automation-tasks.json` فيكمل بعد إعادة تشغيل الخادم.

إذا نُقل حساب أو فُصل أثناء المؤقت، يقرأ التطبيق سجل التدقيق: إن ثبت أن شخصًا آخر نقله، يعيده إلى الروم بمحاولات محدودة؛ وإن نقله صاحب الحساب أو تعذر تحديد الفاعل، ينتهي المؤقت وتعود المهام. يحتاج ذلك صلاحية `View Audit Log` في السيرفر، وسجل الفصل (`MEMBER_DISCONNECT`) لا يحدد الحساب المستهدف، لذلك لا يمكن الجزم فيه. لا يستطيع التطبيق إعادة الحساب إلى سيرفر طُرد منه أو إلى روم لا يملك صلاحية دخوله.

## طريقة الاستخدام

1. **Accounts**: اربط حسابًا واحدًا بالتوكن، أو عدة حسابات دفعة واحدة: كل حساب في سطر، بصيغة `name | token` أو التوكن وحده. السطر الذي يفشل يبقى في المربع ويظهر سببه. الحساب الذي يرفض Discord توكنه يُزال فورًا من الخادم والصفحة مع رومه ومهامه وإعداداته، ويظهر اسمه والسبب في Activity؛ ولإعادته يُربط بتوكنه الجديد. أما بعد انقطاع Discord أو الشبكة فيبقى الحساب ويعود تلقائيًا، أو فورًا بزر **إعادة الاتصال** عند الحساب في Dashboard، وبه يعود أيضًا الحساب الذي طلب Discord التحقق منه بعد أن تكمله. وإزالة حساب متصل تكون بأمر `disconnect`. من القسم نفسه تُدخل الحسابات إلى سيرفر برابط دعوة (التفاصيل في الأسفل)، أو تفحص عضويتها فيه.
2. **Voice**: حدد الحسابات، ثم السيرفر والروم، ثم اضغط **دخول الروم**. تجمع القائمة سيرفرات كل الحسابات المتصلة، ويظهر عند السيرفر والروم كم حسابًا من المحدد يصل إليه، ومن داخله الآن، وهل هو ممتلئ. أزرار `Unmute` و`Mute` و`Deafen` و`Video` و`Stream` تضع الحالة المختارة على الحسابات المحددة الموجودة داخل روم، ولا تعكسها. تظهر نتيجة كل حساب وحده مع سبب الفشل.
3. **Automation**: اختر نوع المهمة (تنقّل بين الرومات أو تبديل الحالات)، ثم السيرفر والحسابات، ثم رومين أو حالتين على الأقل، ثم الفاصل. الحساب الذي لا يستطيع المشاركة يبقى ظاهرًا مع السبب. لا تستخدم المهمة أي روم خارج ما حددته، ويمكن أن يكون الترتيب عشوائيًا. من المهام العاملة تفتح التفاصيل أو تضيف حسابات أو توقف المهمة. إذا نقلت حسابًا أو غيّرت حالته بيدك أثناء المهمة، يبقى تغييرك حتى خطوتها القادمة.
4. **Profile**: حدد الحسابات ثم اعرض تاقات السيرفرات المتاحة لها واضغط التاق لوضعه. يُعرض ما إذا كان التاق متاحًا لكل المحدد أو لبعضه، ولا يُحسب ناجحًا إلا إذا ظهر على الحساب في Discord. ومن القسم نفسه ترفع صور الأفتار والبنر وتضبط تبديلها تلقائيًا. البنر يحتاج Nitro كاملًا.
5. **Playing**: اختر السيرفر والروم الكتابي والأزرار بالترتيب، وعبارة تُرسل بعد كل زر إن أردت، ثم الحسابات. يُفحص الروم بالفاصل الذي تحدده، ويُضغط الزر فور ظهوره. يمكن حفظ الإعداد بدون تشغيل، وتعديله، ونسخه إلى حسابات أخرى.
6. **Commands**: يشرح الأوامر التي تُكتب في Discord، ويعرض آخرها مع نتيجة كل أمر وسبب فشله أو الحسابات التي لم يشملها.
7. **Activity** يحفظ آخر 500 عملية في هذا المتصفح فقط، و**Resources** يعرض استهلاك الخادم.

### دخول الحسابات إلى سيرفر

ضع رابط الدعوة، وحدد الحسابات، واضغط **دخول السيرفر**. تدخل الحسابات واحدًا بعد الآخر، ويكمل الخادم ولو أغلقت الصفحة، ويوقف زر **إيقاف** الحسابات التي لم يأتِ دورها. تظهر لكل حساب خطواته، وسبب الرفض إن رُفض.

- **القوانين والأسئلة:** يوافق الحساب على قوانين السيرفر، ويختار أول خيار في كل سؤال إلزامي، ويظهر في النتائج ما اختاره. السؤال الذي يحتاج كتابة تجيبه بنفسك في تطبيق Discord. وإذا أردت أن تفعل ذلك كله بنفسك، ألغِ خيار **اقبل القوانين وأجب أسئلة السيرفر**.
- **سيرفر توافق إدارته على كل عضو:** يُرسل طلب الانضمام، وتتحدث الحالة تلقائيًا بعد الموافقة، ثم يوضع التاق إن اخترته.
- **طلب تحقق (CAPTCHA) أو رفض بسبب نشاط غير معتاد:** أدخل الحساب بنفسك من تطبيق Discord. يلاحظ الخادم أنه صار عضوًا ويكمل الخطوات الباقية. وإذا رُفضت ثلاثة حسابات متتالية بهذا السبب، لا تُجرَّب بقية الحسابات.

## الأجهزة المحاكاة وحدودها

لكل حساب جهاز محاكى يُحفظ في `data/discord-client-profiles.json`: نظام التشغيل، والمتصفح أو عميل Discord، ولغة الجهاز ومنطقته الزمنية، وإيقاع الحساب. يُختار الجهاز من الكتالوج عند أول اتصال، ويبقى كما هو بعد ذلك.

- **الكوكيز:** يضع Discord الكوكيز `__dcfduid` و`__sdcfduid` عند تحميل صفحته، لا عند طلبات API. لذلك يحمّل الحساب الذي لا يملكها صفحة `discord.com/login` مرة واحدة قبل أول طلب API، ويحفظ منها ما أرسله Discord فعلًا. لم يُحاكَ تحميل الصفحة للجهاز المكتبي (`Discord Client`) لأن سلوكه غير مُتحقَّق منه، فتبقى كوكيزه من ردود API كما كانت. يُكتب في السجل اسم الكوكي فقط، لا قيمته، ويدل `none` على أن Discord لم يرسل شيئًا.
- **أسماء الحسابات:** الاسم المكوّن من 16 حرفًا سداسيًا محجوز، لأن الخادم يستعمله مفتاحًا داخليًا لحساب بلا اسم. يرفض الاتصال اسمًا من هذا الشكل يكتبه المستخدم، وإذا جاء الاسم من ملف Discord يُلحق به `-acct`. الحسابات المحفوظة قبل هذا التغيير بمثل هذا الاسم تعمل كما كانت، لكن يُنصح بتغيير اسمها.
- **الإيقاع:** يُكتب كل تغيير في الإيقاع إلى الملف خلال 5 ثوانٍ على الأكثر، ويُكتب ما بقي في الذاكرة عند إيقاف الخادم بـ `SIGTERM` أو `SIGINT`. انقطاع الكهرباء أو `SIGKILL` قد يفقد آخر 5 ثوانٍ.
- **الحساب بلا جهاز:** يأخذ المنطقة الزمنية التي سيأخذها جهازه من الكتالوج، لا ساعة الخادم.
- **تحديث الكتالوج:** يُسجَّل في كل جهاز رقم مراجعة الكتالوج الذي صُنع منه. عند تغيير الرقم يُحدَّث عند الاتصال التالي حقلا الإصدار (`browserVersion`، `browserUserAgent`، `clientVersion`، `clientBuildNumber`) فقط. لا تتغير أنظمة التشغيل ولا اللغة ولا المنطقة ولا معرّف الجهاز.
- **ملف كتالوج اختياري:** لتحديث الإصدارات دون تعديل الكود، ضع `data/device-catalog.json` بالصيغة التالية، وفيها الكتالوج كاملًا:

  ```json
  { "revision": 3, "reviewedAt": "2026-12-28", "catalog": [ { "id": "win10-chrome-131", "os": "Windows", "browser": "Chrome", "browserVersion": "...", "browserUserAgent": "...", "clientBuildNumber": 700817, "locale": "en-US", "timezone": "America/New_York", "releaseChannel": "stable", "platform": "Desktop", "device": "" } ] }
  ```

  عند الإقلاع يسجّل الخادم عمر آخر مراجعة للكتالوج، ويحذّر إذا تجاوز 60 يومًا. إذا لم يُذكر `reviewedAt`، يسجّل أن القيم لم تُراجع بالكامل أمام Discord.

**حدود لا يمكن إزالتها بالكود:**

- القيم الافتراضية في الكتالوج مُحدَّثة ومحققة (2026-12-28 UTC) للمتصفحات فقط: Chrome `160.0.8195.45`، Edge `159.0.4402.78`، Firefox `162.0.2`، Safari `27.0` (`macOS 27.3.1`)، ورقم بناء الويب `700817`. أما عميل Discord المكتبي القديم (`win10-discord-130`: `1.0.9175`، `Electron 33.2.0`، بناء `348920`) فيسبق فرض DAVE (مارس 2026)، لذا استُبعد من الاختيار العشوائي للحسابات الجديدة (`selectable: false`) وأُبقي فقط لتوافق الأجهزة المحفوظة سابقًا حتى يتوفر رقم بناء مكتبي موثّق. إذا تغيرت الإصدارات الحقيقية لاحقًا، حدّث `device-catalog.json`.
- المحاكاة تغطي ترويسات HTTP وخصائص الجهاز فقط. بصمة TLS (JA3/JA4) وترتيب بروتوكول Gateway وسلوكه لا تُحاكى، وقد تختلف عن المتصفح أو عميل Discord الحقيقي حتى مع ترويسات مطابقة.
- الأجهزة المحفوظة قبل هذا التغيير تحمل رقم مراجعة أقدم، وستُحدَّث حقول الإصدار عند اتصال حسابها التالي. لا يُغيَّر الجهاز بالكامل ولا يُعاد توليده تلقائيًا.

## Camera and screen-share behavior

`Video` and `Stream` send a short generated H.264 test picture made with `ffmpeg-static`. The app never uses the camera or the screen of your device.

Both use the streaming library `@dank074/discord-video-stream`, because it supports DAVE and the login library does not. The account leaves the room for a moment and enters it again when a stream starts, since Discord sends the connection details only on entry. Only one media connection exists per account, and starts are queued. Railway's Railpack deployment includes `libzstd1` for the WebRTC native addon, and a missing addon is detected before a long handshake. This is an experimental, unofficial client path and may fail when Discord changes its media requirements. Failures are logged in `data/media-events.log`.

## Project layout

| Path | Responsibility |
| --- | --- |
| `server.js` | Express API, account connections, voice state, media, tasks, tags, Playing, and storage |
| `public/index.html` | Structure of the page and its icons |
| `public/styles.css` | Colors, components, both themes, and the phone layout |
| `public/app.js` | Start, navigation, login, theme, and language |
| `public/js/` | Shared state and API calls (`core.js`), live events (`live.js`), texts (`messages.js`, `i18n.js`), lists, pickers, and windows |
| `public/js/sections/` | One file per section of the page |
| `test/` | Voice core, whole workflows on a simulated Discord, and the page |
| `scripts/` | Syntax check and load test |

## Security note

Automating Discord user accounts can violate Discord's Terms of Service and may result in account action. Use this project only with accounts and credentials you are authorized to control. Never commit a real token.


## Simple interface

The interface has nine sections with English names and a short hint in the chosen language: `Dashboard`, `Accounts`, `Profile`, `Voice`, `Automation`, `Playing`, `Commands`, `Activity`, and `Resources`. Only one section is shown at a time. The address keeps the section (`#voice`), so reloading the page and the browser's back button work.

Actions on accounts use one result window. It shows the name of the action, its progress, and for every account that it is done or why it failed. Background refreshes stay silent and do not interrupt the workflow. Deleting, stopping a task and stopping everything ask first. A sign at the top shows whether the page is connected to the server.

## Clear status controls and large account lists

Technical voice states use the same English names everywhere: `Mute`, `Unmute`, `Deafen`, `Video`, and `Stream`, each with its own icon and a short explanation. Lists to choose from can be searched and scroll inside their own frame, so a large number of accounts remains usable without stretching the page.


## Railway security requirements

عند النشر على Railway يجب ضبط `NODE_ENV=production` وإنشاء `APP_PASSWORD` قوية وعشوائية داخل Railway Variables، وكذلك `DATA_ENCRYPTION_KEY` ثابتة وعشوائية. في وضع الإنتاج تعمل الواجهة بنظام مغلق افتراضيًا؛ أي طلب API بدون Cookie صالحة يعيد `401`. توكنات Discord تدخل فقط عبر واجهة HTTPS المصادق عليها، ولا يعيدها أي endpoint. تُحفظ نسخة مشفرة في `accounts.enc`، وبناءً على طلب المالك تُحفظ كذلك نسخة نصية مقروءة في `accounts.json` داخل مجلد البيانات المستبعد من Git. تعامل مع ملف JSON والنسخ الاحتياطية وRailway Volume على أنها أسرار مكشوفة لمن لديه وصول إليها؛ يجب عدم مشاركتها أو رفعها مطلقًا. يجب الإبقاء على HTTPS وعدم وضع Node خلف proxy عام يلغي المصادقة.

يطبق الخادم كذلك Security Headers، وContent Security Policy، وحدود حجم الطلب، وRate Limiting، وتحديد محاولات المصادقة، و`Cache-Control: no-store` لاستجابات API، وتنقيح رسائل الأخطاء من أنماط token وpassword وauthorization. ملفات الجلسات وملفات البث الناتجة أثناء التشغيل مستثناة من Git. إذا تعرض مشروع Railway أو جلسة المتصفح أو السجلات أو Variables، يجب تغيير `APP_PASSWORD` وتدوير جميع توكنات Discord فورًا.

قبل النشر، تحقق من وجود `APP_PASSWORD` داخل Railway Variables، ومن عدم ظهور أي توكن في Build Logs أو Deployment Logs، ومن أن `/api/health` يعيد `401` بدون Cookie المصادقة. حافظ على المستودع Private، ولا ترفع `.env` أو صادرات Railway أو مجلد `data/` أو لقطات شاشة تحتوي على توكنات أو Browser Storage منسوخ.


## Owner and client access

Set two different Railway Variables in production:

```env
APP_PASSWORD=long-random-owner-password
CLIENT_PASSWORD=different-long-random-client-password
```

`APP_PASSWORD` is the owner credential. `CLIENT_PASSWORD` is a separate client credential. The first successful client login creates a random device cookie and stores only its SHA-256 hash in `data/client-binding.json`; the raw client password and raw device value are never written to disk. Later attempts using `CLIENT_PASSWORD` from a different browser or device are rejected until `CLIENT_PASSWORD` is changed in Railway. Changing the variable changes its fingerprint and resets the binding, allowing one new client device to register. Owner access remains available independently through `APP_PASSWORD`.

The lock button at the top logs this browser out. Ten wrong passwords from one address within 15 minutes stop its logins for the rest of that time; right ones do not count. The backup for moving is shown to the owner only.

Do not use the same value for both variables. Changing either password invalidates the corresponding signed access cookies. The one-device rule cannot protect a browser session after its HttpOnly cookie has been stolen; rotate `CLIENT_PASSWORD` immediately if that is suspected.

For permanent Railway data, create and mount a Railway Volume at `/app/data` (or set `DATA_DIR` to the mounted path). The application writes account exports with an atomic temporary-file rename, preserves saved records across partial reconnects and outages, and performs a final synchronous persistence pass on `SIGTERM` and `SIGINT`. After authentication, `/api/storage/status` reports the active data directory, account file, file sizes, saved-account count, and connected-account count so the deployment can be verified without inspecting tokens.
