import type { Linha } from "@prisma/client";

/*
 * O que a cliente vê no catálogo público.
 *
 * Tipo próprio, e não um `Pick` da linha do catálogo interno, de propósito:
 * campo novo no catálogo interno (custo, fornecedor, saldo) não pode aparecer
 * aqui por descuido. Para vazar, alguém teria de escrevê-lo neste arquivo.
 */
export type PecaVitrine = {
  id: string;
  linha: Linha;
  /** O perfume de onde o decant sai: junta frasco e decants no mesmo card. */
  perfumeId: string | null;
  sku: string;
  nome: string;
  categoria: string;
  tamanho: string | null;
  /** Prata 925, Banhado a ouro… (só semijoia, e só se cadastrado). */
  material: string | null;
  /** O preço que vai para a venda: o promocional, quando é menor. */
  preco: number;
  /** O sugerido riscado ("DE"), só quando há promoção. */
  precoDe: number | null;
  descontoPct: number | null;
  /** Último dia da promoção (ISO), quando ela tem data para acabar. */
  promocaoAte: string | null;
  /** A cliente vê "disponível" ou "esgotada", nunca a quantidade. */
  disponivel: boolean;
  foto: string | null;
  /** Até 3, a capa primeiro (João, 02/12). `foto` é a primeira delas. */
  fotos: string[];
};

/*
 * Um card do catálogo. Peças com o mesmo nome e categoria e tamanhos
 * diferentes (aliança aro 16, 17, 18; perfume 100 ml e 5 ml) são cadastradas
 * uma a uma, cada uma com seu código, estoque e preço. A cliente vê UM card e
 * escolhe o tamanho, a pedido do João.
 */
export type ModeloVitrine = {
  chave: string;
  nome: string;
  categoria: string;
  /** Perfume escolhe por "Volume"; o resto, por "Tamanho". */
  linha: Linha;
  /** Na ordem de tamanho; a primeira disponível é a que o card abre escolhida. */
  variantes: PecaVitrine[];
};
