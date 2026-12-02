import "server-only";

import { prisma } from "@/lib/prisma";
import { NaoEncontrado } from "@/lib/errors";
import { dataDoCampo } from "@/lib/dia";
import type { DevedorDados } from "./devedor.schemas";

/*
 * Cada parcela vira uma CONTA A RECEBER ligada à cliente — o mesmo lugar onde
 * moram as parcelas do crediário. Assim, sem caminho novo, ela aparece em
 * "A receber", na agenda, na previsão, no "Cobrar clientes" do Início e como
 * "devendo" nos Cadastros; receber é a baixa de sempre.
 *
 * A data da dívida vai em `dataCompra` ("quando a compra foi feita, não
 * quando vence"), que é exatamente o que ela é.
 */
export async function registrarDevedor(d: DevedorDados) {
  const cliente = await prisma.cliente.findUnique({ where: { id: d.clienteId }, select: { nome: true } });
  if (!cliente) throw new NaoEncontrado("Cliente");

  const quando = dataDoCampo(d.dataDivida);
  const n = d.parcelas.length;
  await prisma.$transaction(
    d.parcelas.map((p, k) =>
      prisma.conta.create({
        data: {
          tipo: "RECEBER",
          descricao: `${d.descricao} · ${cliente.nome}`,
          valor: p.valor,
          vencimento: new Date(`${p.vencimento}T12:00:00`),
          clienteId: d.clienteId,
          dataCompra: quando,
          parcela: n > 1 ? k + 1 : null,
          deParcelas: n > 1 ? n : null,
        },
        select: { id: true },
      }),
    ),
  );
  return { parcelas: n, cliente: cliente.nome };
}
