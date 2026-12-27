FROM node:22-alpine

# postgresql16-client нужен для ежедневного и еженедельного pg_dump
RUN apk add --no-cache postgresql16-client tzdata

WORKDIR /app

COPY package.json ./
RUN npm install

COPY tsconfig.json 001_init.sql ./
COPY src ./src

RUN npm run build

EXPOSE 3000

CMD ["npm", "start"]
