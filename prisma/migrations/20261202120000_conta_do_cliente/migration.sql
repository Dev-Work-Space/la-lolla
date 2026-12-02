-- Dívida cadastrada direto na cliente ("Adicionar devedor", 02/12). Aditiva:
-- a coluna nasce vazia em todas as contas que já existem, que continuam
-- ligadas à venda ou ao fornecedor como antes. Escrita a partir do
-- `prisma migrate diff`.

-- AlterTable
ALTER TABLE "contas" ADD COLUMN     "clienteId" TEXT;

-- CreateIndex
CREATE INDEX "contas_clienteId_idx" ON "contas"("clienteId");

-- AddForeignKey
ALTER TABLE "contas" ADD CONSTRAINT "contas_clienteId_fkey" FOREIGN KEY ("clienteId") REFERENCES "clientes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
