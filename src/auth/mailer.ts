// Envio de e-mails. Em desenvolvimento so escreve no log; na nuvem (etapa B7) vira o SES da AWS.
export interface Mailer {
  sendPasswordResetCode(email: string, code: string): Promise<void>;
}

export const consoleMailer: Mailer = {
  async sendPasswordResetCode(email, code) {
    console.log(`[e-mail] Para ${email}: seu codigo para trocar a senha do TinyStock e ${code}`);
  },
};
