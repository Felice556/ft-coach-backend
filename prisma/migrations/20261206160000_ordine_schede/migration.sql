-- Ordine delle schede scelto dal trainer: solo una colonna nuova, vuota (null) per tutte le schede che ci sono già. Nessun dato toccato.
ALTER TABLE "Scheda" ADD COLUMN "ordine" INTEGER;
