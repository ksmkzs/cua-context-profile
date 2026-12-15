// Typing filter: app.typeText(...) on macOS silently drops every character that is not ASCII
// ("abc日本語123" arrives as "abc123", without an error; seen in Safari and Dictionary with app
// 26.1212). Such text is pasted instead; the runtime's own paste puts the clipboard back.
//
// Line breaks and tabs at either end are still typed, because there they are key presses (Return to
// submit, Tab to move on). Those inside the text are part of what is pasted.
export const BANNER = `{
  const c = globalThis.cua;
  if (c && typeof c.getApp === 'function' && c.computer?.target === 'mac' && !c.typeTextGuard) {
    Object.defineProperty(c, 'typeTextGuard', {value: true});
    const getApp = c.getApp;
    c.getApp = async (...args) => {
      const app = await getApp.apply(c, args);
      if (typeof app?.typeText !== 'function' || typeof app.paste !== 'function') return app;
      return {...app, typeText: async (text, ...rest) => {
        if (typeof text !== 'string' || rest.some(x => x !== undefined) || !/[^\\x00-\\x7f]/.test(text)) return app.typeText(text, ...rest);
        const [, before, body, after] = /^([\\r\\n\\t]*)([^]*?)([\\r\\n\\t]*)$/.exec(text);
        if (before) await app.typeText(before);
        await app.paste(body);
        if (after) await app.typeText(after);
      }};
    };
  }
}
`;

export default function create({env = process.env} = {}) {
  return env.CUA_PROXY_TYPE_TEXT === 'off' ? null : {name: 'type-text', banner: BANNER};
}
