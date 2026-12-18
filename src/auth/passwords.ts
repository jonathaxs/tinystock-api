import bcrypt from "bcryptjs";

// Custo do bcrypt: cada +1 dobra o tempo. 12 leva por volta de 0,2 s, lento para quem tenta
// adivinhar senhas em massa e rapido o bastante para um login.
const COST = 12;

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, COST);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

// Hash de uma senha qualquer, usado quando o e-mail nao existe: o login gasta o mesmo tempo
// nos dois casos, e ninguem descobre pela demora quais e-mails tem conta.
const dummyHash = bcrypt.hashSync("senha-que-ninguem-usa", COST);

export async function fakeVerify(password: string): Promise<false> {
  await bcrypt.compare(password, dummyHash);
  return false;
}
