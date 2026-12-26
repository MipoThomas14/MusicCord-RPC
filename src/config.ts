import dotenv from "dotenv";
import pkg from "../package.json" with {type: 'json'};
import { fileURLToPath } from "node:url";


const config = {
  discordClientId: "1383582633547792505",
  userAgent: `MusicCord-RPC/${pkg.version} ( https://github.com/MipoThomas14/MusicCord-RPC )`,
};

export default config;