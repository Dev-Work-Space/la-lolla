import { z } from "zod";

/*
 * "Adicionar devedor" (João, 02/12): quem já devia à loja antes do sistema.
 * Não é venda — não entra no faturamento nem na margem —, é dinheiro a
 * receber ligado à cliente. A entrada que ela já pagou só abate do total: o
 * dinheiro entrou antes, não está no caixa de hoje (decisões do João).
 *
 * Sem "use server": a tela e a action usam o mesmo schema.
 */

const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Data inválida.");
const dinheiro = z.number().finite().max(1_000_000, "Valor alto demais.");

export const devedorSchema = z
  .object({
    clienteId: z.string().trim().min(1, "Escolha quem está devendo.").max(40),
    descricao: z.string().trim().min(2, "Diga do que é a dívida.").max(120),
    dataDivida: data,
    total: dinheiro.positive("Informe o valor total da dívida."),
    entrada: dinheiro.min(0, "A entrada não pode ser negativa.").default(0),
    parcelas: z
      .array(z.object({ vencimento: data, valor: dinheiro.positive("Parcela sem valor.") }))
      .min(1, "Combine ao menos uma parcela.")
      .max(36, "No máximo 36 parcelas."),
  })
  .superRefine((v, ctx) => {
    const saldo = Math.round((v.total - v.entrada) * 100) / 100;
    if (saldo <= 0) {
      ctx.addIssue({ code: "custom", path: ["entrada"], message: "A entrada já cobre a dívida toda: não sobra nada a receber." });
      return;
    }
    const soma = Math.round(v.parcelas.reduce((s, p) => s + p.valor, 0) * 100) / 100;
    if (Math.abs(soma - saldo) > 0.01) {
      ctx.addIssue({
        code: "custom",
        path: ["parcelas"],
        message: `As parcelas somam R$ ${soma.toFixed(2).replace(".", ",")}, mas faltam R$ ${saldo.toFixed(2).replace(".", ",")}.`,
      });
    }
  });

export type DevedorInput = z.input<typeof devedorSchema>;
export type DevedorDados = z.output<typeof devedorSchema>;
