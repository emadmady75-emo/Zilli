const localPreview = process.env.MARED_LOCAL_MODE === '1';

export default {
  ...(localPreview ? { distDir: '.next-local' } : {}),
  logging: { serverFunctions: false },
};
