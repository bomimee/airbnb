// A mailer that prints each email to the console instead of sending it: local
// development only (MAIL_PROVIDER=log, which production refuses).
export const createLogMailer = ({ log = console.log } = {}) => ({
  provider: "log",
  send: async ({ to, subject, text }) => {
    log(`[mail] (not sent) to ${to}: ${subject}\n${text}`);
    return { id: null };
  },
});
