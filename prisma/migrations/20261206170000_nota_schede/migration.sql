-- Nota del trainer in cima alla sezione Schede: solo due colonne nuove, vuote (null) per tutti gli utenti che ci sono già. Nessun dato toccato.
ALTER TABLE "User" ADD COLUMN "notaSchede" TEXT;
ALTER TABLE "User" ADD COLUMN "notaSchedeIl" TIMESTAMP(3);
