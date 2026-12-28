FROM node:22-alpine

RUN apk add --no-cache postgresql-client tzdata

WORKDIR /opt/opora

COPY package.json ./
RUN npm install --include=dev

COPY tsconfig.json 001_init.sql ./
COPY src ./src

RUN ls -la src && npm run build && ls -la dist && test -f dist/index.js

EXPOSE 3000

CMD ["npm", "start"]
