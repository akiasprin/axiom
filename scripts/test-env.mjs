// Use the default model and session writer lock unless a test sets its own.
delete process.env.AXIOM_MODEL;
delete process.env.AXIOM_SESSION_WRITER_LOCK;
