# helenka-pokladni-denik

## Napojení na Faktury (jednosměrně Helenka → Faktury)

Výdaj s přílohou (účtenkou) jde do Faktur **až po schválení v Helence**: po kliknutí na „Schválit“
pošle aplikace jeho `id` na `/api/faktury` (Vercel funkce `api/faktury.js`). Ta si výdaj načte ze
Supabase a účtenku odešle do Faktur (`POST /api/v1/uctenky`) jako doklad ke schválení. Uložení
neschváleného výdaje do Faktur nic neposílá. Úprava už schváleného výdaje doklad ve Fakturách jen obnoví, nový nezaloží (starší schválené účtenky se tak do Faktur samy nedostanou). Zpět se nic nevrací. Po úpravě nebo stornu se doklad
ve Fakturách obnoví (kategorie → kód nákladů podle názvu, způsob platby, částky, schválení,
odkaz `?tx=<id>` zpět do Helenky); storno ho ve Fakturách zruší.

Nastavení ve Vercelu — **jen pro Production** (Preview sdílí živou DB, nenastavovat):

- `FAKTURY_API_URL` — např. `https://alba-rosa.cz/faktury/api/v1`
- `FAKTURY_TOKENS` — JSON `{"1":"fk_…"}`: klíč je `firma_id` z Helenky, hodnota API token
  firmy ve Fakturách (Nastavení firmy → API, oprávnění „účtenky“).

Bez těchto proměnných funkce nic neposílá (vrací `skipped`) a Helenka funguje jako dřív.
Posílají se jen schválené výdaje s přílohou, ne vklady ani storna. Opakované volání nevytvoří
duplicitu (`external_id = helenka-<id>`). Selhání Faktur neovlivní ukládání v Helence.
Tokeny nikdy do repozitáře — repo je veřejné.
