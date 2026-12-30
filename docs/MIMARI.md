# FundoCap'i baştan tasarlasak

Karar belgesi · 2026-12-29. Soru: site bugün sıfırdan yazılsa nasıl kurulurdu,
bugünkü koddan oraya nasıl gidilir?

**Cevap:** Ürün "sayfa" değil, "kanıtlı rakam"dır. Her rakam SEC bildirimine
bağlı, yayından önce bağımsız bir okuyucuyla kontrol edilmiş ve bilinmiyorsa
boş olur. Bu ilkenin gerektirdiği doğrulama katmanı bu değişiklikle eklendi.
Depolamanın git dışına taşınması hazırdır, anahtarların girilmesini bekler
(`docs/VERI-DEPOSU.md`).

## 1. Vazgeçilmez kurallar

| # | Kural | Nerede uygulanıyor |
|---|---|---|
| 1 | Bir kavramın tek tanımı vardır | ağırlık `bookWeights.js`, devir `turnover.js`, bölünme `splitAdjust.js`, kimlik `securityMaster.js` |
| 2 | Ham bildirim ile türetilen rakam ayrıdır; türetilen her zaman yeniden üretilebilir | EDGAR disk önbelleği → `build-guru-history.mjs` |
| 3 | Yayından önce, sitenin okuyucusundan ayrı yazılmış ikinci bir okuyucu kontrol eder | `reconcile-edgar.mjs` → `build-accuracy.mjs` → `/accuracy` |
| 4 | Bilinmeyen rakam tahmin edilmez, boş kalır | `bookFigures`, `holdingsChanges.whole()` |
| 5 | Eski portföy yeni çeyrek adına konuşmaz | `filingStatus.js`, `consensusBuild.js` |
| 6 | Hatalı veri yayınlanmaz, eskisi kalır | `dataAudit.js` kapısı |

## 2. Tanımlar (bu değişiklikle kesinleşen)

- **Ağırlık** = satır değeri ÷ hisselerin toplam değeri. 13F opsiyonu dayanak
  hissenin tam değeriyle yazar (Citadel 2026 Q3: 899,6 milyar dolarlık tablonun
  717,1 milyarı opsiyon). Opsiyon satırı aynı tabanla ölçülür, %100'ü aşabilir.
- **Devir** = alım + satım değeri ÷ ortalama hisse portföyü. Citadel 2026 Q3:
  eski tabanla %13,9, doğrusu %68,7.
- **Son 1 yıl** = son fiyat gününden geriye tam 12 ay. Önceden çeyrek başına
  yuvarlanıyor, 15 aya kadar uzuyordu.
- **Konsensüs çeyreği** = panelin %75'inin bildirdiği en yeni çeyrek. Yalnız o
  çeyreğin portföyleri sayılır; bildirmeyenler `absent` listesinde adıyla durur.
- **Şirket kimliği** = sembol, CUSIP değil. CUSIP değişikliği alım-satım değildir
  (Exxon Mobil → ExxonMobil Holdings, Eylül 2026).

## 3. Hedef mimari

```
SEC EDGAR ─► ham arşiv ─► ayrıştırma ─► kimlik + bölünme ─► türetilen tablolar
             (değişmez)        │                                   │
                               └──► bağımsız okuyucu ──► denetim kapısı
                                                                   │
                                                   nesne deposu (sürümlü)
                                                                   │
                                        API / SSR ◄── "yayındaki sürüm" işareti
```

| Katman | Bugün | Baştan tasarımda | Durum |
|---|---|---|---|
| Doğrulama | 98 fon satır satır, 8.787 fon toplam bazında | aynı | **kuruldu** |
| Fon durumu (13F-NT, geciken) | sayfada, konsensüste, getiride | aynı | **kuruldu** |
| Kimlik | OpenFIGI + incelenmiş düzeltme tablosu + denetim kuralı | aynı | **kuruldu** |
| Bölünmeler | sağlayıcı tablosu + ~8.700 bildirimden çıkarım | ücretli ikinci kaynak | çıkarım kuruldu |
| Veri deposu | git: her veri commit'i bir site yayını | nesne deposu + sürüm işareti | kod hazır, kapalı |
| Pro verisi | herkese açık depoda | özel kova | kod hazır, kapalı |
| Kod yayını | veriyle birlikte | veriden bağımsız | depo taşınınca |

## 4. Neden veri git'ten çıkmalı

- `api/_data` 222 MB, `client/public` 79 MB. Fonksiyon paketi Vercel'in 250 MB
  sınırına yaklaşmıştı; logolar paketten çıkarıldı, ama fiyat arşivi büyüyor.
- Vercel maliyetinin ~%75'i build; build'lerin çoğu veri commit'i.
- Depo herkese açık olduğu için Pro tabloları indirilebilir.

**Geçiş**

Seçilen yol: kod herkese açık kalır (Actions ücretsiz), veri özel bir Cloudflare R2
kovasına taşınır (ücretsiz sınır içinde). Kod hazırdır ve `DATA_SOURCE=r2` olana kadar
kapalıdır; kurulum, geçiş ve geri dönüş adımları: `docs/VERI-DEPOSU.md`.
Site veriyi yine derleme sırasında alır, yani veri değişimi hâlâ bir build'dir;
kod yayınını veriden ayırmak sonraki adımdır.

## 5. Bilerek yapılmayanlar

- **Veritabanına tam geçiş.** Tablolar gecede bir değişir ve bütün okunur;
  sürümlü dosya daha ucuz ve geri alması daha kolaydır. Supabase kullanıcı
  verisi için kalır.
- **Çerçeve değişikliği.** React + SSR sorun değildi; hatalar tanım ve kimlikteydi.
- **Fonun kendi hatasını düzeltmek.** Bildirim olduğu gibi gösterilir, işaretlenir.

## 6. Bilinen sınırlar

- 13F nakit, açığa satış, tahvillerin çoğu ve ABD dışı hisseleri içermez.
- Çeyrek içi bölünme, bir sonraki bildirimle fiyat arşivi ayrışana kadar
  çıkarılamaz. Kâr payı ve şirket ayrılması bölünme sayılmaz.
- Eski çeyreklerde opsiyon tutarı yalnız son 13 çeyrek için okunur; daha
  eskisinde ağırlık tabanı bildirimin tamamı olabilir.
