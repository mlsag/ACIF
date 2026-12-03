// Servidor SMTP mínimo, só em 127.0.0.1, para testar o EmailCanal sem internet nem dependência nova.
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { createServer as createServerTls } from 'node:tls';

export interface RoteiroSmtp {
  /** TLS desde o início (porta 465), com este certificado. */
  tls?: { key: string; cert: string };
  saudacao?: string;
  /** Linhas extras do EHLO, como "AUTH PLAIN". */
  extensoes?: string[];
  auth?: string;
  mail?: string;
  rcpt?: string;
  /** Resposta depois do corpo da mensagem. */
  fimDados?: string;
  /** Segura a resposta ao fim da mensagem até esta promessa terminar. */
  reterFimDados?: Promise<void>;
  /** Aceita a conexão e nunca responde. */
  mudo?: boolean;
  /** Responde ao EHLO com uma linha de continuação a cada N ms, sem nunca terminar. */
  gotejarMs?: number;
  /** Derruba a conexão ao receber este comando. */
  cairEm?: string;
}

export class SmtpFalso {
  readonly comandos: string[] = [];
  readonly mensagens: string[] = [];
  private readonly sockets = new Set<Socket>();

  private constructor(
    private readonly servidor: Server,
    private readonly roteiro: RoteiroSmtp,
  ) {}

  static async iniciar(roteiro: RoteiroSmtp = {}): Promise<SmtpFalso> {
    const servidor = roteiro.tls ? createServerTls(roteiro.tls) : createServer();
    const smtp = new SmtpFalso(servidor, roteiro);
    servidor.on(roteiro.tls ? 'secureConnection' : 'connection', (socket: Socket) =>
      smtp.atender(socket),
    );
    await new Promise<void>((resolve) => servidor.listen(0, '127.0.0.1', resolve));
    return smtp;
  }

  get porta(): number {
    return (this.servidor.address() as AddressInfo).port;
  }

  async parar(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.servidor.close(() => resolve()));
  }

  private atender(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    if (this.roteiro.mudo) return;

    const responder = (linha: string) => socket.write(`${linha}\r\n`);
    let buffer = '';
    let recebendoDados = false;
    responder(this.roteiro.saudacao ?? '220 smtp.example.com ESMTP');

    socket.on('data', (pedaco) => {
      buffer += pedaco.toString('utf8');
      for (;;) {
        const separador = recebendoDados ? '\r\n.\r\n' : '\r\n';
        const fim = buffer.indexOf(separador);
        if (fim === -1) return;
        const trecho = buffer.slice(0, fim);
        buffer = buffer.slice(fim + separador.length);
        if (recebendoDados) {
          recebendoDados = false;
          this.mensagens.push(trecho);
          const aceitar = () => responder(this.roteiro.fimDados ?? '250 2.0.0 aceita');
          if (this.roteiro.reterFimDados) void this.roteiro.reterFimDados.then(aceitar);
          else aceitar();
          continue;
        }
        this.comandos.push(trecho);
        const verbo = trecho.split(' ')[0]!.toUpperCase();
        if (verbo === this.roteiro.cairEm) {
          socket.destroy();
          return;
        }
        if (verbo === 'DATA') recebendoDados = true;
        this.responderComando(verbo, responder, socket);
      }
    });
  }

  private responderComando(verbo: string, responder: (l: string) => void, socket: Socket): void {
    switch (verbo) {
      case 'EHLO': {
        if (this.roteiro.gotejarMs) {
          const timer = setInterval(() => responder('250-X-GOTA'), this.roteiro.gotejarMs);
          socket.on('close', () => clearInterval(timer));
          return;
        }
        const linhas = ['smtp.example.com', ...(this.roteiro.extensoes ?? [])];
        linhas.forEach((l, i) => responder(`250${i === linhas.length - 1 ? ' ' : '-'}${l}`));
        return;
      }
      case 'AUTH':
        return responder(this.roteiro.auth ?? '235 2.7.0 ok');
      case 'MAIL':
        return responder(this.roteiro.mail ?? '250 2.1.0 ok');
      case 'RCPT':
        return responder(this.roteiro.rcpt ?? '250 2.1.5 ok');
      case 'DATA':
        return responder('354 envie');
      case 'QUIT':
        responder('221 tchau');
        socket.end();
        return;
      default:
        return responder('502 5.5.1 comando não suportado');
    }
  }
}
