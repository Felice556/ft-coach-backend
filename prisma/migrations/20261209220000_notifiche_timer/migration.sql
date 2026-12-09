-- Notifica a fine recupero: due tabelle nuove, vuote. Nessun dato esistente viene toccato.

-- CreateTable
CREATE TABLE "PushIscrizione" (
    "id" SERIAL NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "creataIl" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" INTEGER NOT NULL,

    CONSTRAINT "PushIscrizione_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AvvisoTimer" (
    "scadeIl" TIMESTAMP(3) NOT NULL,
    "titolo" TEXT NOT NULL,
    "testo" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,

    CONSTRAINT "AvvisoTimer_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE UNIQUE INDEX "PushIscrizione_endpoint_key" ON "PushIscrizione"("endpoint");

-- CreateIndex
CREATE INDEX "PushIscrizione_userId_idx" ON "PushIscrizione"("userId");

-- CreateIndex
CREATE INDEX "AvvisoTimer_scadeIl_idx" ON "AvvisoTimer"("scadeIl");

-- AddForeignKey
ALTER TABLE "PushIscrizione" ADD CONSTRAINT "PushIscrizione_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AvvisoTimer" ADD CONSTRAINT "AvvisoTimer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
