// The project imports its TypeScript files as ".js". Node needs telling.
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (!/^\.\.?\/.*\.js$/.test(specifier)) throw error;
      return next(specifier.slice(0, -3) + ".ts", context);
    }
  },
});
