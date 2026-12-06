FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production DEMO_MODE=0 DATABASE_PATH=/data/switchboard.db
VOLUME /data
EXPOSE 8787
CMD ["npm", "start"]
