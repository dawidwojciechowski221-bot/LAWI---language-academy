# Lawi Language Academy

Prywatna, głosowa aplikacja do nauki języków z nauczycielem AI.

- **Frontend:** statyczne pliki w `public/` (PWA), serwowane przez Cloudflare Workers Assets
- **Backend:** `src/worker.js` (Cloudflare Worker) - logowanie, sesje głosowe, zapis lekcji
- **Baza i logowanie:** Supabase (projekt `lawi`), RLS na każdej tabeli
- **Głos:** OpenAI Realtime API (`gpt-realtime-2.1`) przez WebRTC; przeglądarka dostaje tylko krótkotrwały token

## Konfiguracja (jednorazowo)

1. Cloudflare: *Workers & Pages -> Create -> Import a repository* i wskaż to repozytorium (build command puste, deploy command `npx wrangler deploy`). Nazwa Workera: `lawi-api`.
2. Worker -> *Settings -> Variables and Secrets* -> dodaj **Secret** `OPENAI_API_KEY`.
3. Supabase (projekt `lawi`) -> *Authentication*:
   - utwórz swojego użytkownika (e-mail + hasło),
   - wyłącz publiczną rejestrację (*Sign In / Providers -> Allow new users to sign up: off*).
4. (opcjonalnie) w `wrangler.jsonc` wpisz swój e-mail w `ALLOWED_EMAILS`.
5. W panelu OpenAI ustaw miesięczny limit wydatków.

## Lokalnie

```
npm install
echo 'OPENAI_API_KEY=sk-...' > .dev.vars
npx wrangler dev
```

## Stan

- [x] Baza i RLS
- [x] Logowanie, profil, język, poziom
- [x] Rozmowa głosowa z nauczycielem (lekcja prowadzona i swobodna), transkrypcja zapisywana w bazie
- [ ] Podsumowania lekcji, wyciąganie błędów i słownictwa do bazy
- [ ] Test diagnostyczny, program nauki, powtórki
- [ ] Licznik kosztów (`usage_log`) i limity dzienne
- [ ] Ikony PWA, testy na telefonie
