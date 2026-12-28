FROM node:22-alpine

RUN apk add --no-cache postgresql-client tzdata

WORKDIR /app

COPY package.json ./
RUN npm install

COPY tsconfig.json 001_init.sql ./
COPY src ./src

RUN npm run build

EXPOSE 3000

CMD ["npm", "start"]
