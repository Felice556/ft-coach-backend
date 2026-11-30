-- Esercizi a tempo (plank e simili): solo una colonna nuova, false per tutti gli esercizi che ci sono già. Nessun dato toccato.
ALTER TABLE "Esercizio" ADD COLUMN "aTempo" BOOLEAN NOT NULL DEFAULT false;
