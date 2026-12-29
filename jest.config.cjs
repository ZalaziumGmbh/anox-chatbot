/** @type {import('jest').Config} */
module.exports = {
  testPathIgnorePatterns: ["/node_modules/"],
  // Jest 29 cannot require the ESM parser modules directly like Node 22.
  transform: {
    "^.+\\.js$": [
      "babel-jest",
      {
        plugins: [
          "@babel/plugin-transform-export-namespace-from",
          "@babel/plugin-transform-modules-commonjs",
        ],
      },
    ],
  },
  transformIgnorePatterns: [
    "/node_modules/(?!(?:htmlparser2|domhandler|domelementtype|domutils|dom-serializer|entities)/)",
  ],
};
