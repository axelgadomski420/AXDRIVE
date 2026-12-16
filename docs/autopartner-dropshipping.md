# Częstuj × Auto Partner — rekonesans integracji (2026-12-16)

## Co potwierdzono w OFICJALNYCH źródłach Auto Partner SA

Źródło główne: strona „Dropshipping w AP", autopartner.com/dropshipping-w-ap/ (oficjalna strona Auto Partner SA):

- Dropshipping = model, w którym sprzedawca nie trzyma magazynu: „Po złożeniu zamówienia przez klienta możesz za pomocą specjalnie przygotowanego interfejsu przekazać je bezpośrednio do naszego magazynu." AP kompletuje i wysyła towar do kupującego.
- AP oferuje **dedykowane feedy produktowe** — „specjalnie przygotowane pliki zawierające szczegółowe informacje o produktach", do prezentowania oferty w kanałach sprzedaży online.
- Skala oferty: „niemal pół miliona produktów w kilkudziesięciu grupach produktowych, które mamy na stanie".
- Droga współpracy (3 kroki, oficjalnie): **1)** kontakt: `drop@autopartner.com`; **2)** podpisanie **umowy współpracy** — dopiero po niej następuje wybór sposobu integracji i pełen dostęp do katalogu; **3)** sprzedaż online: „Dzięki integracji z systemem AP, możesz szybko aktualizować stany magazynowe, automatyzować zamówienia".
- Dane spółki (z tej samej strony): Auto Partner S.A., ul. Ekonomiczna 20, 43-150 Bieruń, KRS 0000291327, NIP 634 001 10 17, tel. 32 325 15 00, kontakt@autopartner.com.
- Katalogi internetowe AP (apcat.eu / apnext.eu / apwebkat.eu) nie są sklepami — to narzędzia B2B dla klientów po zalogowaniu (OWS Auto Partner, apnext.eu/Documents/OWS PL.pdf).

## Czego NIE da się potwierdzić publicznie (stan na 2026-12-16)

- **Brak publicznej dokumentacji API/webservice Auto Partnera.** AP nie publikuje endpointów, formatów ani protokołu integracji dropshippingowej. Kształt techniczny (adres webservice, autoryzacja, format zamówienia i statusów) jest ustalany po podpisaniu umowy współpracy.
- Format feedu produktowego (kolumny, separator, kodowanie, harmonogram) — również niepubliczny; feed jest „dedykowany", tj. przygotowywany dla partnera po umowie.

## Potwierdzenia pośrednie (integratorzy zewnętrzni — NIE źródła AP)

Zgodne relacje integratorów (PartsManager, retailhub, ZYNQ — strony tych firm, nie Auto Partnera):

- Podłączenie wymaga trzech danych z konta dropshippingowego AP: **numer klienta, hasło klienta, hasło webservice** (+ nazwa sklepu).
- Katalog/stany/ceny pochodzą z **pliku produktowego hurtowni**; kod katalogowy produktu w sklepie musi być **kodem towaru Auto Partner**, bo ten kod idzie w zamówieniu do AP.
- Zamówienie do AP = pozycje (kod towaru + ilość) + adres kupującego + etykieta kurierska A6 generowana po stronie sprzedawcy.
- Status wysyłki odpytywany cyklicznie (u PartsManager co godzinę).

Traktujemy to jako hipotezę roboczą warstwy integracji — do potwierdzenia w umowie właściciela. Warstwa sklepu Częstuj w `cloudflare/` (nazwa techniczna: axdrive) jest zbudowana pod ten kształt, ale **nie udaje połączenia**: bez danych dostępowych pokazuje uczciwy stan `autopartner_unconfigured`, a zamówienia kolejkuje lokalnie.

## Co blokuje właściciel (blokada zewnętrzna)

1. Kontakt `drop@autopartner.com` i podpisanie umowy dropshippingowej z Auto Partner SA (wymaga firmy właściciela — NIP/REGON).
2. Po umowie: przekazanie Muse danych dostępowych (numer klienta, hasło webservice) przez sejf + przykładowego feedu produktowego — wtedy: mapowanie kolumn feedu 1:1, włączenie synchronizacji i realne wysyłanie zamówień kanałem AP.
