// Verificação real do EmailCanal (T15). Lê as credenciais do ambiente e envia uma mensagem sintética.
// Uso, com a api de pé: docker compose exec api npm run -s email:testar -w backend -- <destino>
// Saída: 0 = aceito pelo servidor SMTP, 1 = falha no envio, 2 = uso ou configuração inválida.
import { EmailCanal } from '../src/canais/email-canal.js';
import { lerConfigEmail } from '../src/config.js';

async function principal(): Promise<number> {
  const [email, ...resto] = process.argv.slice(2);
  if (!email || resto.length > 0) {
    console.error('uso: npm run -s email:testar -w backend -- <e-mail de destino>');
    return 2;
  }

  let cfg;
  try {
    cfg = lerConfigEmail();
  } catch (erro) {
    // As mensagens do lerConfigEmail só citam nomes de variáveis.
    console.error(erro instanceof Error ? erro.message : 'configuração de e-mail inválida');
    return 2;
  }

  const resultado = await new EmailCanal(cfg).enviar(
    { email, telefone: null },
    {
      assunto: 'ACIF: mensagem de teste',
      corpo:
        'Esta é uma mensagem sintética de teste do ACIF, projeto acadêmico da Fatec Garça.\n\n' +
        'Se ela chegou, a configuração de e-mail está funcionando. Não é preciso responder.\n',
    },
  );
  if (!resultado.ok) {
    const tipo = resultado.temporario ? 'temporário' : 'definitivo';
    console.error(`falha (${resultado.codigo}, erro ${tipo}): ${resultado.mensagem}`);
    return 1;
  }
  console.log(
    cfg.capturaLocal
      ? 'ok, mas só no SMTP local de captura: NÃO é envio real e não comprova a entrega'
      : 'ok: o provedor aceitou a mensagem. Confira se ela chegou na caixa de entrada ou no spam',
  );
  return 0;
}

process.exitCode = await principal();
