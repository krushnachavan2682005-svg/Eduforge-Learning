import { Sequelize } from "sequelize";
import dotenv from "dotenv";
import path from "path";
import { asyncLocalStorage } from "../constants/request-context";
dotenv.config({ path: path.resolve(__dirname, "../../.env") });
const isProduction = process.env.NODE_ENV === "production";
const dbName = isProduction
  ? process.env.DB_NAME?.trim() || "eduforge_learning"
  : "eduforge_learning";
const dbUser = process.env.DB_USER ?? "postgres";
const dbPass = isProduction
  ? process.env.DB_PASS ?? ""
  : process.env.DB_PASS ?? "krushna123";
const dbPort = Number(process.env.DB_PORT || 5432);

if (isProduction && !process.env.DB_PASS) {
  throw new Error("DB_PASS environment variable is required in production");
}

// main database
const sequelize = new Sequelize(dbName, dbUser, dbPass, {
  host: process.env.DB_HOST ?? "localhost",
  port: Number.isFinite(dbPort) ? dbPort : 5432,
  dialect: "postgres",
  // logging: (sql,timing)=>{
  //   const store=asyncLocalStorage.getStore();

  //   let timestamp=new Date().toISOString()
  //   if(store){
  //     store.queryCount++
  //   }
  //  console.log(`[${timestamp}] ${sql}`);    },
});

export const connectDB = async () => {
  try {
    await sequelize.authenticate();
    console.log(" Connected to main database");
    await sequelize.sync();
    console.log("new tables created succeafully")

  } catch (error: any) {
    console.error(" Database connection failed:", error.message);
  }
};

export { sequelize };
