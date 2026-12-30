# Veri deposu: verinin herkese açık repodan çıkması

Kod herkese açık kalır (GitHub Actions bu sayede ücretsiz), Pro verisi özel bir
Cloudflare R2 kovasına taşınır. Anahtar `DATA_SOURCE` değişkenidir:

- boş ya da `git` → bugünkü düzen: işler veriyi repoya commit'ler.
- `r2` → işler ve Vercel derlemesi veriyi kovadan okur, işler kovaya yazar.

Kod: `api/_lib/dataStore.js`, komut: `scripts/data-store.mjs`, test: `tests/data-store.test.mjs`.

## Nasıl çalışır

- Kovada tek tek dosya yok; `snapshots/<zaman>.gz` içinde bütün veri (~5.350 dosya, ~43 MB) ve
  hangisinin geçerli olduğunu söyleyen `latest.json` var.
- Her iş başta `pull` yapar, sonunda yalnız kendi dosyalarını `push` eder. İki iş aynı anda
  biterse kova ikinciyi reddeder; o da ötekinin dosyalarını alıp yeniden dener. Kayıp olmaz.
- Her dosya özetiyle (sha256) kontrol edilir; dosya sayısı %20'den çok düşerse yazma reddedilir.
- `push` sonrasında Vercel'e deploy hook ile yayın istenir. Kongre ve yabancı şirket verisi
  acil değildir: son yayın 12 saati geçmediyse bir sonrakini bekler.
- Son 60 anlık görüntü ve her ayın ilki (24 ay) saklanır: en çok ~3,6 GB. R2'nin ücretsiz sınırı 10 GB.
- Logolar, `domains.json`, `config/` ve `client/src/data/guru-slugs.js` git'te kalır.

## Bir kerelik kurulum

Anahtarları sohbete, issue'ya ya da koda yazmayın; yalnız aşağıdaki alanlara girin.

### 1. Cloudflare

1. R2 → **Create bucket** → ad `fundocap-data`, konum *Automatic* (jurisdiction seçmeyin).
   **Public access** kapalı kalsın.
2. R2 → **Manage API tokens** → iki anahtar oluşturun, ikisi de yalnız `fundocap-data` kovasına:
   - `github` — *Object Read & Write*
   - `vercel` — *Object Read only*
3. Her birinin *Access Key ID* ve *Secret Access Key* değeri bir kez gösterilir. *Account ID* R2 ana sayfasındadır.

### 2. Vercel → `13-f-radar`

1. Settings → Git → **Deploy Hooks** → ad `data`, dal `main` → adresi kopyalayın.
2. Settings → Environment Variables (Production **ve** Preview):

   | Ad | Değer |
   |---|---|
   | `R2_ACCOUNT_ID` | Account ID |
   | `R2_ACCESS_KEY_ID` | `vercel` anahtarının kimliği |
   | `R2_SECRET_ACCESS_KEY` | `vercel` anahtarının gizli değeri |

### 3. GitHub → repo → Settings → Secrets and variables → Actions → Secrets

| Ad | Değer |
|---|---|
| `R2_ACCOUNT_ID` | Account ID |
| `R2_ACCESS_KEY_ID` | `github` anahtarının kimliği |
| `R2_SECRET_ACCESS_KEY` | `github` anahtarının gizli değeri |
| `VERCEL_DEPLOY_HOOK` | 2.1'deki adres |

Kova adı farklıysa Vercel'e ve iş akışlarına ayrıca `R2_BUCKET` eklemek gerekir; aynı adı kullanın.

Buraya kadar site hiçbir şey fark etmez.

## Geçiş

Gece işlerinin çalışmadığı bir saatte (ör. 15:00–23:00 UTC):

1. Actions → **Data store** → `seed` (veri zaten varsa `seed --force`), ardından `verify` → "0 missing, 0 extra, 0 different".
2. Vercel'de `DATA_SOURCE` = `r2` (Production ve Preview).
3. GitHub → Actions → **Variables** → `DATA_SOURCE` = `r2` (secret değil, variable; küçük harf).
4. Actions → *Build insider trading data* işini elle başlatın: "stored", "deployment requested" ve
   ardından Vercel'de yeşil bir yayın görülmeli.
5. 2–3 gece sorunsuz geçince veri git'ten silinir (ayrı PR), sonra git geçmişi temizlenir. **Geçmiş
   temizlenmeden eski veri herkese açık kalır.** Bu adım geri alınamaz, ayrıca onay ister.

## Geri dönüş

Veri henüz git'teyken: iki yerdeki `DATA_SOURCE` değişkenini silin. Site git'teki son veriye döner
(geçişten sonraki günler eksik kalır, gece işleri tamamlar).

Bozuk bir veri yayınlandıysa: `latest.json` içindeki `previous` bir önceki anlık görüntünün adıdır.

## Yerelde ve yeni bir iş yazarken

- Veri git'ten çıktıktan sonra yerel çalışma için R2 değişkenlerini tanımlayıp
  `DATA_SOURCE=r2 node scripts/data-store.mjs pull` çalıştırın (salt okunur anahtar yeter).
- Yeni bir iş veri okuyorsa `npm ci` adımından sonra "Get the data" adımını, veri yazıyorsa
  `push` adımını ister; `tests/data-store.test.mjs` ikisini de denetler.
- Actions çıktıları herkese açıktır: veriyi artifact ya da cache olarak yüklemeyin.
- Kovaya yalnız `main` dalındaki işler yazar.
