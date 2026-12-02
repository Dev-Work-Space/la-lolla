import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ErroDominio, NaoEncontrado } from "@/lib/errors";
import { apagarImagem, subirImagemPeca } from "@/lib/storage";
import { dataDoCampo, fimDoDia } from "@/lib/dia";
import type { CriarPecaDados, InsumoDados, OrdemFotos, PecaComCusto, PecaPublica, PecaVisivel } from "./peca.schema";

/*
 * Aqui mora a REGRA DE NEGÓCIO. Nem a página nem a action decidem nada:
 * elas autenticam, validam formato e delegam. Assim a regra é testável sem
 * subir servidor, e existe num lugar só.
 */

/** Regra 2.1: custo = código do fornecedor × fator. */
export function calcularCusto(codigoFornecedor: number, fator: number): number {
  return Math.round(codigoFornecedor * fator * 100) / 100;
}

/** Margem sobre o preço de tabela. Null quando falta um dos dois. */
export function calcularMargem(custo: number | null, preco: number | null): number | null {
  if (custo === null || preco === null || preco === 0) return null;
  return Math.round(((preco - custo) / preco) * 1000) / 10; // %, 1 casa
}

const dec = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));

/**
 * Regra 2.3: o SKU interno é nosso (LL-0001) e não tem relação com o código
 * do fornecedor. Gerado dentro da transação para dois cadastros simultâneos
 * não receberem o mesmo número.
 */
/* A promoção vale até o FIM do dia escolhido, na hora da loja. Sem preço
   promocional não há o que acabar: a data é descartada. */
function fimDaPromocao(dados: Pick<CriarPecaDados, "precoPromocional" | "promocaoAte">): Date | null {
  if (dados.precoPromocional === undefined || !dados.promocaoAte) return null;
  const dia = dataDoCampo(dados.promocaoAte);
  return dia ? fimDoDia(dia) : null;
}

export async function proximoSku(tx: Prisma.TransactionClient): Promise<string> {
  const ultima = await tx.peca.findFirst({
    where: { sku: { startsWith: "LL-" } },
    orderBy: { sku: "desc" },
    select: { sku: true },
  });
  const n = ultima ? Number(ultima.sku.slice(3)) + 1 : 1;
  if (!Number.isFinite(n)) throw new ErroDominio("ERRO_INTERNO", "Não consegui gerar o código do produto.");
  return `LL-${String(n).padStart(4, "0")}`;
}

/*
 * O ponto de segurança mais importante do módulo: a peça sai daqui já
 * filtrada. Não existe caminho em que o custo chegue a quem não pode vê-lo,
 * porque o campo nem entra no objeto.
 */
function projetar(p: LinhaPeca, saldo: number, veFinanceiro: boolean): PecaVisivel {
  const publica: PecaPublica = {
    id: p.id,
    sku: p.sku,
    nome: p.nome,
    categoria: p.categoria,
    tamanho: p.tamanho,
    tipo: p.tipo,
    precoTabela: dec(p.precoTabela),
    saldo,
    imagemThumb: p.imagens[0]?.pathThumb ?? null,
  };

  if (!veFinanceiro) return publica;

  const custo = dec(p.custo);
  const comCusto: PecaComCusto = {
    ...publica,
    codigoFornecedor: dec(p.codigoFornecedor),
    fator: dec(p.fator),
    custo,
    margem: calcularMargem(custo, publica.precoTabela),
  };
  return comCusto;
}

const selecao = {
  id: true,
  sku: true,
  nome: true,
  categoria: true,
  tamanho: true,
  tipo: true,
  precoTabela: true,
  codigoFornecedor: true,
  fator: true,
  custo: true,
  imagens: { where: { principal: true }, take: 1, select: { pathThumb: true } },
} satisfies Prisma.PecaSelect;

type LinhaPeca = Prisma.PecaGetPayload<{ select: typeof selecao }>;

export async function listarPecas(opcoes: {
  busca?: string;
  tipo?: "PECA" | "INSUMO";
  veFinanceiro: boolean;
}): Promise<PecaVisivel[]> {
  const { busca, tipo, veFinanceiro } = opcoes;

  const where: Prisma.PecaWhereInput = {
    arquivada: false,
    ...(tipo ? { tipo } : {}),
    ...(busca
      ? {
          OR: [
            { nome: { contains: busca, mode: "insensitive" } },
            { sku: { contains: busca, mode: "insensitive" } },
            { categoria: { contains: busca, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const pecas = await prisma.peca.findMany({ where, select: selecao, orderBy: { nome: "asc" }, take: 300 });
  if (pecas.length === 0) return [];

  // Regra 2.4: saldo é a SOMA dos movimentos, nunca um campo editável.
  // Uma agregação só para todas as peças, em vez de N consultas.
  const saldos = await prisma.movimentoEstoque.groupBy({
    by: ["pecaId"],
    where: { pecaId: { in: pecas.map((p) => p.id) } },
    _sum: { delta: true },
  });
  const porPeca = new Map(saldos.map((s) => [s.pecaId, s._sum.delta ?? 0]));

  return pecas.map((p) => projetar(p, porPeca.get(p.id) ?? 0, veFinanceiro));
}

export async function buscarPeca(id: string, veFinanceiro: boolean): Promise<PecaVisivel> {
  const p = await prisma.peca.findUnique({ where: { id }, select: selecao });
  if (!p) throw new NaoEncontrado("Produto");

  const agg = await prisma.movimentoEstoque.aggregate({
    where: { pecaId: id },
    _sum: { delta: true },
  });
  return projetar(p, agg._sum.delta ?? 0, veFinanceiro);
}

/**
 * Cria a peça e sobe a foto.
 *
 * A ordem aqui não é livre. A foto precisa do id da peça para nomear o
 * arquivo no bucket, então a peça nasce primeiro — mas se a subida falhar, a
 * peça é APAGADA. Uma peça de catálogo sem foto é justamente o que a
 * documentação proíbe, e deixá-la ali "pela metade" obrigaria a pessoa a
 * descobrir sozinha que precisa editar e completar.
 *
 * Apagar é seguro neste ponto e só neste ponto: a peça acabou de nascer, não
 * tem venda, movimento nem orçamento apontando para ela.
 *
 * A subida fica FORA da transação de propósito: é uma chamada de rede que
 * pode levar segundos, e segurar uma conexão do banco aberta esse tempo todo
 * é como travar a fila do caixa para atender o telefone.
 */
export async function criarPeca(dados: CriarPecaDados, veFinanceiro: boolean, novas: File[] = []) {
  const peca = await criarRegistroDaPeca(dados, veFinanceiro);

  if (novas.length) {
    try {
      await aplicarFotos(peca.id, novas.map((_, i) => `novo:${i}`), novas);
    } catch (e) {
      await prisma.peca.delete({ where: { id: peca.id } }).catch(() => {});
      throw e;
    }
  }

  return peca;
}

/*
 * ATÉ 3 FOTOS, NA ORDEM QUE A TELA PEDIU (João, 02/12). A primeira é a capa:
 * é ela que a lista, a venda, o PDV e a etiqueta mostram; o catálogo das
 * clientes passa as três.
 *
 * A ordem dos passos é a mesma da troca de foto de antes, por um motivo só:
 * nada some antes de o novo estar seguro.
 *   1. sobe os arquivos novos (fora da transação: é rede, pode levar segundos);
 *      se um falhar, apaga os que já subiram e nada muda na peça;
 *   2. numa transação: tira as fotos que saíram, cria as novas, marca a capa;
 *   3. só então apaga do bucket os arquivos das fotos que saíram.
 */
const pathsDe = (i: { pathThumb: string; pathMedia: string; pathOriginal: string }) => [i.pathThumb, i.pathMedia, i.pathOriginal];

async function aplicarFotos(pecaId: string, ordem: OrdemFotos, novas: File[]) {
  const atuais = await prisma.imagemPeca.findMany({
    where: { pecaId },
    select: { id: true, pathThumb: true, pathMedia: true, pathOriginal: true },
  });
  const ids = new Set(atuais.map((a) => a.id));
  const manter = ordem.filter((o) => o.startsWith("id:")).map((o) => o.slice(3));
  if (manter.some((id) => !ids.has(id))) {
    throw new ErroDominio("NAO_ENCONTRADO", "Uma das fotos não existe mais. Feche a janela e abra o produto de novo.");
  }
  const usadas = ordem.filter((o) => o.startsWith("novo:")).map((o) => Number(o.slice(5)));
  if (usadas.some((i) => i >= novas.length) || usadas.length !== novas.length) {
    throw new ErroDominio("REGRA_NEGOCIO", "As fotos chegaram pela metade. Tente salvar de novo.");
  }

  const subidas: Awaited<ReturnType<typeof subirImagemPeca>>[] = [];
  try {
    for (const f of novas) subidas.push(await subirImagemPeca(pecaId, f));
  } catch (e) {
    await apagarImagem(subidas.flatMap(pathsDe)).catch(() => {});
    throw e;
  }

  const saem = atuais.filter((a) => !manter.includes(a.id));
  await prisma.$transaction(async (tx) => {
    if (saem.length) await tx.imagemPeca.deleteMany({ where: { id: { in: saem.map((s) => s.id) } } });
    await tx.imagemPeca.updateMany({ where: { pecaId }, data: { principal: false } });
    for (const [pos, o] of ordem.entries()) {
      if (o.startsWith("id:")) {
        if (pos === 0) await tx.imagemPeca.update({ where: { id: o.slice(3) }, data: { principal: true }, select: { id: true } });
        continue;
      }
      const img = subidas[Number(o.slice(5))]!;
      await tx.imagemPeca.create({
        data: { pecaId, ...img, principal: pos === 0 },
        select: { id: true },
      });
    }
  });

  if (saem.length) await apagarImagem(saem.flatMap(pathsDe)).catch(() => {});
}


/*
 * Os campos de custo que entram no banco, ou nenhum. Dois jeitos (17/11):
 * código × fator (semijoia) ou o valor pago digitado (perfume). No valor pago
 * o código e o fator são apagados: senão a próxima edição recalcularia o
 * custo pelo código velho.
 */
function camposDeCusto(dados: CriarPecaDados, veFinanceiro: boolean) {
  if (!veFinanceiro) return {};
  if (dados.codigoFornecedor !== undefined && dados.fator !== undefined) {
    return {
      codigoFornecedor: dados.codigoFornecedor,
      fator: dados.fator,
      custo: calcularCusto(dados.codigoFornecedor, dados.fator),
    };
  }
  if (dados.custoPago !== undefined) {
    return { codigoFornecedor: null, fator: null, custo: dados.custoPago };
  }
  return {};
}

/** Material é coisa de semijoia: produto que mudou de linha perde o material junto. */
function materialDe(dados: CriarPecaDados): string | null {
  return dados.linha === "SEMIJOIA" && dados.material ? dados.material : null;
}

/** Perfume sem tamanho escrito mostra o volume ("100 ml"): é por ele que a cliente escolhe no catálogo. */
function tamanhoDe(dados: CriarPecaDados): string | null {
  if (dados.tamanho) return dados.tamanho;
  return dados.linha === "PERFUMARIA" && dados.volumeMl ? `${dados.volumeMl} ml` : null;
}

async function criarRegistroDaPeca(dados: CriarPecaDados, veFinanceiro: boolean) {

  return prisma.$transaction(async (tx) => {
    const sku = await proximoSku(tx);

    return tx.peca.create({
      data: {
        sku,
        nome: dados.nome,
        categoria: dados.categoria,
        tipo: dados.tipo,
        linha: dados.linha,
        volumeMl: dados.volumeMl ?? null,
        material: materialDe(dados),
        tamanho: tamanhoDe(dados),
        precoTabela: dados.precoTabela ?? null,
        precoPromocional: dados.precoPromocional ?? null,
      promocaoAte: fimDaPromocao(dados),
        minimo: dados.minimo,
        fornecedorId: dados.fornecedorId || null,
        // Sem permissão de financeiro os campos de custo ficam de fora: a peça
        // nasce SEM custo, em vez de nascer com custo errado.
        ...camposDeCusto(dados, veFinanceiro),
      },
      select: { id: true, sku: true, nome: true },
    });
  });
}

/**
 * Atualização é MERGE, não replace — a mesma lição do app antigo: um vendedor
 * edita o nome da peça sem apagar o custo que ele nem enxerga. Os campos
 * financeiros só entram no update quando quem edita pode vê-los.
 */
export async function editarPeca(
  id: string,
  dados: CriarPecaDados,
  veFinanceiro: boolean,
  /* Sem isto (tela antiga, sonda), as fotos ficam como estão. */
  fotos?: { ordem: OrdemFotos; novas: File[] },
) {
  const existe = await prisma.peca.findUnique({ where: { id }, select: { id: true } });
  if (!existe) throw new NaoEncontrado("Produto");

  if (fotos) await aplicarFotos(id, fotos.ordem, fotos.novas);

  return prisma.peca.update({
    where: { id },
    data: {
      nome: dados.nome,
      categoria: dados.categoria,
      tipo: dados.tipo,
      linha: dados.linha,
      volumeMl: dados.volumeMl ?? null,
      material: materialDe(dados),
      tamanho: tamanhoDe(dados),
      precoTabela: dados.precoTabela ?? null,
      precoPromocional: dados.precoPromocional ?? null,
      promocaoAte: fimDaPromocao(dados),
      minimo: dados.minimo,
      fornecedorId: dados.fornecedorId || null,
      ...camposDeCusto(dados, veFinanceiro),
    },
    select: { id: true, sku: true },
  });
}

/**
 * A peça que já usa este código do fornecedor. No app antigo o cadastro
 * avisava: "se for a mesma peça, use Nova compra para repor o estoque em vez
 * de cadastrar de novo" — peça duplicada parte o estoque em dois.
 */
export async function pecaComCodigoFornecedor(codigo: number) {
  return prisma.peca.findFirst({
    where: { codigoFornecedor: codigo, tipo: "PECA", arquivada: false },
    select: { id: true, nome: true, categoria: true },
  });
}

/** Os fornecedores do seletor do cadastro de peça — só o que o seletor mostra. */
export async function fornecedoresParaPeca() {
  return prisma.fornecedor.findMany({ select: { id: true, nome: true }, orderBy: { nome: "asc" }, take: 300 });
}

/** Saldo atual = soma dos movimentos. Uma consulta, sem carregar a lista. */
export async function saldoDe(pecaId: string): Promise<number> {
  const r = await prisma.movimentoEstoque.aggregate({
    where: { pecaId },
    _sum: { delta: true },
  });
  return r._sum.delta ?? 0;
}

/**
 * Regra 2.4: estoque só muda por movimento. Não existe "editar o saldo" —
 * existe registrar entrada ou saída, e o saldo é consequência.
 *
 * Tudo numa transação: o saldo é relido aqui dentro, então saldo negativo é
 * recusado mesmo que a tela estivesse velha (documentação, seção 15).
 */
export async function movimentarEstoque(entrada: {
  pecaId: string;
  delta: number;
  motivo: "COMPRA" | "VENDA" | "DEVOLUCAO" | "AJUSTE" | "INVENTARIO" | "PERDA";
  origem?: string;
  observacao?: string;
  /** O dia em que aconteceu: a peça voltou ao fornecedor na terça, o app foi aberto na quinta. */
  data?: Date;
  /** Devolução ao fornecedor que devolve o dinheiro: entra no caixa o custo das unidades. */
  creditoNoCaixa?: boolean;
}) {
  if (entrada.delta === 0) {
    throw new ErroDominio("DADOS_INVALIDOS", "O movimento não pode ser zero.");
  }
  const { creditoNoCaixa, ...movimento } = entrada;

  return prisma.$transaction(async (tx) => {
    const peca = await tx.peca.findUnique({
      where: { id: entrada.pecaId },
      select: { nome: true, custo: true, totalRecebido: true, arquivada: true },
    });
    if (!peca || peca.arquivada) throw new NaoEncontrado("Produto");

    const agg = await tx.movimentoEstoque.aggregate({
      where: { pecaId: entrada.pecaId },
      _sum: { delta: true },
    });
    const atual = agg._sum.delta ?? 0;
    if (atual + entrada.delta < 0) {
      throw new ErroDominio(
        "REGRA_NEGOCIO",
        `Saldo insuficiente: há ${atual} un. de ${peca.nome} em estoque. Confira a quantidade.`,
      );
    }

    await tx.movimentoEstoque.create({ data: movimento, select: { id: true } });

    /*
     * "Total recebido" é o que veio do fornecedor: sobe na compra e desce na
     * devolução AO FORNECEDOR (a única devolução com delta negativo — a do
     * cliente põe a peça de volta). Ajuste, venda e perda não mexem nele: é
     * como o app antigo fazia com o `qtdEntrada`.
     */
    if (entrada.motivo === "COMPRA" && entrada.delta > 0) {
      await tx.peca.update({
        where: { id: entrada.pecaId },
        data: { totalRecebido: { increment: entrada.delta } },
      });
    }
    if (entrada.motivo === "DEVOLUCAO" && entrada.delta < 0) {
      await tx.peca.update({
        where: { id: entrada.pecaId },
        data: { totalRecebido: Math.max(0, peca.totalRecebido + entrada.delta) },
      });
    }

    if (creditoNoCaixa) {
      const custo = peca.custo ? Number(peca.custo) : 0;
      if (custo <= 0) {
        throw new ErroDominio(
          "REGRA_NEGOCIO",
          "Este produto não tem custo cadastrado, então não dá para calcular o crédito. Desmarque o crédito ou cadastre o código do fornecedor no produto.",
        );
      }
      await tx.lancamento.create({
        data: {
          descricao: `Crédito por devolução · ${peca.nome}`,
          valor: Math.round(custo * Math.abs(entrada.delta) * 100) / 100,
          categoria: "Outros",
          ...(entrada.data ? { data: entrada.data } : {}),
        },
        select: { id: true },
      });
    }

    return { saldo: atual + entrada.delta };
  });
}

/* ══════════════════════ EXCLUIR (ARQUIVAR) ══════════════════════ */

/*
 * A documentação pede que, ao excluir, o app avise o que está em jogo:
 * unidades em estoque e seu valor a custo, reservas em orçamento, vendas em
 * que a peça aparece e se ela ainda consta a acertar com o fornecedor.
 *
 * E diz duas coisas que decidem a implementação inteira:
 *   "as vendas ficam, com o nome gravado"
 *   "as movimentações são preservadas"
 *
 * Ou seja: excluir NÃO apaga a linha. Apagar de verdade levaria junto o
 * histórico de estoque e quebraria as vendas antigas, que apontam para a
 * peça. Excluir aqui é ARQUIVAR — a peça sai de todas as listas (o catálogo,
 * os insumos, os indicadores e o painel já filtram `arquivada: false`) e tudo
 * que já aconteceu continua de pé.
 */
export type ImpactoExcluir = {
  nome: string;
  sku: string;
  saldo: number;
  valorACusto: number;
  reservadas: number;
  vendas: number;
  aAcertar: boolean;
};

/*
 * AS PEÇAS QUE A LOJA AINDA DEVE.
 *
 * "A pagar" vem do que existe de verdade: a peça está numa compra que ainda
 * tem parcela em aberto no contas a pagar. Antes era a coluna
 * `pagoFornecedor`, que nascia FALSA em toda peça — peça cadastrada e nunca
 * comprada aparecia "A pagar" sem compra nenhuma (o João viu) — e que nunca
 * era desligada: pagas as parcelas, a peça seguia devendo para sempre.
 *
 * Sem `pecaIds`, vale para o catálogo inteiro.
 */
export async function pecasComDividaAberta(pecaIds?: string[]): Promise<Set<string>> {
  const itens = await prisma.itemCompra.findMany({
    where: {
      ...(pecaIds ? { pecaId: { in: pecaIds } } : {}),
      compra: { parcelas: { some: { tipo: "PAGAR", status: "ABERTA" } } },
    },
    select: { pecaId: true },
    distinct: ["pecaId"],
  });
  return new Set(itens.map((i) => i.pecaId));
}

export async function impactoDeExcluir(pecaId: string): Promise<ImpactoExcluir> {
  const [peca, reserva, devendo] = await Promise.all([
    prisma.peca.findUnique({
      where: { id: pecaId },
      select: {
        nome: true,
        sku: true,
        custo: true,
        movimentos: { select: { delta: true } },
        // Venda cancelada não conta: ela não segura mais nada.
        itensVenda: {
          where: { venda: { status: { not: "CANCELADA" } } },
          select: { vendaId: true },
        },
      },
    }),
    // Reserva é item de orçamento ABERTO — mesma conta da ficha.
    prisma.itemOrcamento.aggregate({
      where: { pecaId, orcamento: { status: "ABERTO" } },
      _sum: { quantidade: true },
    }),
    pecasComDividaAberta([pecaId]),
  ]);
  if (!peca) throw new ErroDominio("NAO_ENCONTRADO", "Produto não encontrado.");

  const saldo = peca.movimentos.reduce((s, m) => s + m.delta, 0);
  const custo = peca.custo ? Number(peca.custo) : 0;

  return {
    nome: peca.nome,
    sku: peca.sku,
    saldo,
    valorACusto: Math.max(saldo, 0) * custo,
    reservadas: reserva._sum.quantidade ?? 0,
    // Uma venda pode ter a peça em mais de uma linha; o que interessa à
    // pessoa é em quantas VENDAS ela aparece.
    vendas: new Set(peca.itensVenda.map((i) => i.vendaId)).size,
    aAcertar: devendo.has(pecaId),
  };
}

export async function excluirPeca(pecaId: string) {
  return prisma.peca.update({
    where: { id: pecaId },
    data: { arquivada: true },
    select: { id: true, nome: true, tipo: true },
  });
}

/* ══════════════════════════ INSUMOS ══════════════════════════ */

/*
 * Insumo é uma Peca com tipo = INSUMO. Mesma tabela de propósito: o insumo
 * entra por compra, sai por movimento e tem custo — exatamente como a peça.
 * Duas tabelas quase iguais só criariam dois caminhos para a mesma regra.
 */
export async function criarInsumo(dados: InsumoDados) {
  return prisma.$transaction(async (tx) => {
    const ultima = await tx.peca.findFirst({
      where: { sku: { startsWith: "IN-" } },
      orderBy: { sku: "desc" },
      select: { sku: true },
    });
    const n = ultima ? Number(ultima.sku.slice(3)) + 1 : 1;
    return tx.peca.create({
      data: {
        sku: `IN-${String(n).padStart(4, "0")}`,
        tipo: "INSUMO",
        nome: dados.nome,
        categoria: "Insumo",
        unidade: dados.unidade,
        minimo: dados.minimo,
        custo: dados.custo ?? null,
      },
      select: { id: true, sku: true },
    });
  });
}

export async function editarInsumo(id: string, dados: InsumoDados) {
  const existe = await prisma.peca.findFirst({
    where: { id, tipo: "INSUMO" },
    select: { id: true },
  });
  if (!existe) throw new NaoEncontrado("Insumo");

  return prisma.peca.update({
    where: { id },
    data: {
      nome: dados.nome,
      unidade: dados.unidade,
      minimo: dados.minimo,
      custo: dados.custo ?? null,
    },
    select: { id: true },
  });
}
