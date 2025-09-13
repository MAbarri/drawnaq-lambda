FROM node:18-slim

WORKDIR /app

# Install runtime dependencies
RUN apt-get update && apt-get install -y openssl ca-certificates && apt-get clean

# Copy app
COPY . .

# Install dependencies
RUN npm install

EXPOSE 3000

CMD ["npm", "run", "start"]
